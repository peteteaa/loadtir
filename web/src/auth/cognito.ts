import { SessionExpiredError, type Auth, type AuthUser } from "./types";

// ---- Pure helpers (exported for tests) ----

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function randomString(c: Pick<Crypto, "getRandomValues">, bytes = 32): string {
  return base64url(c.getRandomValues(new Uint8Array(bytes)));
}

/** S256 code challenge: base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string, subtle: Pick<SubtleCrypto, "digest">): Promise<string> {
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/** Only same-origin relative paths are allowed (blocks open redirects such as //evil.com and /\evil). */
export function sanitizeReturnTo(v: string | null | undefined): string {
  if (!v || !v.startsWith("/") || v.startsWith("//") || v.startsWith("/\\")) return "/";
  return v;
}

/**
 * Decodes the JWT payload WITHOUT verifying the signature. That is fine here: the SPA only uses it
 * to display the user; API Gateway's Cognito authorizer verifies the token on every request.
 */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const v: unknown = JSON.parse(new TextDecoder().decode(base64urlDecode(part)));
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface Tokens {
  idToken: string;
  accessToken: string;
  refreshToken: string;
  /** ms since epoch when the ID token expires */
  expiresAt: number;
}

/** Parses a /oauth2/token response. A refresh response has no refresh_token: keep `prevRefresh`. */
export function parseTokenResponse(json: unknown, now: number, prevRefresh?: string): Tokens {
  const j = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  if (typeof j.error === "string") throw new Error(j.error === "invalid_grant" ? "invalid_grant" : `Sign-in failed (${j.error})`);
  const refreshToken = typeof j.refresh_token === "string" ? j.refresh_token : prevRefresh;
  if (typeof j.id_token !== "string" || typeof j.access_token !== "string" || !refreshToken || typeof j.expires_in !== "number") {
    throw new Error("Sign-in failed: unexpected response from the auth server");
  }
  return { idToken: j.id_token, accessToken: j.access_token, refreshToken, expiresAt: now + j.expires_in * 1000 };
}

// ---- Cognito auth ----

type KV = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export interface CognitoDeps {
  local: KV;
  session: KV;
  fetch: typeof fetch;
  crypto: Pick<Crypto, "getRandomValues"> & { subtle: Pick<SubtleCrypto, "digest"> };
  location: { origin: string; assign(url: string): void };
  now: () => number;
}

const TOKENS_KEY = "lt.auth";
const PKCE_KEY = "lt.pkce";
const RETRY_KEY = "lt.googleRetry";
const REFRESH_MARGIN_MS = 60_000;
const LINKED_ERR = "Already found an entry for username";

function withDefaults(o: Partial<CognitoDeps>): CognitoDeps {
  return {
    local: o.local ?? localStorage,
    session: o.session ?? sessionStorage,
    fetch: o.fetch ?? ((...a) => fetch(...a)),
    crypto: o.crypto ?? crypto,
    location: o.location ?? { origin: location.origin, assign: (u) => location.assign(u) },
    now: o.now ?? Date.now,
  };
}

export function cognitoAuth(
  cfg: { domain: string; clientId: string; googleEnabled: boolean },
  overrides: Partial<CognitoDeps> = {},
): Auth {
  const d = withDefaults(overrides);
  const domain = cfg.domain.replace(/\/+$/, "");
  const redirectUri = `${d.location.origin}/auth/callback`;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((f) => f());

  // Tokens live in localStorage so the session survives reloads and shared tabs. Trade-off: any XSS
  // can read them. Mitigations: rendered markdown is DOMPurify-sanitized; a CSP (via Cloudflare) is
  // the follow-up.
  function readTokens(): Tokens | null {
    try {
      const v = JSON.parse(d.local.getItem(TOKENS_KEY) ?? "null") as Partial<Tokens> | null;
      if (v && typeof v.idToken === "string" && typeof v.accessToken === "string" && typeof v.refreshToken === "string" && typeof v.expiresAt === "number") return v as Tokens;
    } catch {
      /* corrupt */
    }
    return null;
  }
  const writeTokens = (t: Tokens) => d.local.setItem(TOKENS_KEY, JSON.stringify(t));
  function clearSession() {
    d.local.removeItem(TOKENS_KEY);
    emit();
  }

  const form = (body: Record<string, string>) =>
    d.fetch(`${domain}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    });

  async function redirectToAuthorize(path: "/oauth2/authorize" | "/signup", extra: Record<string, string> = {}, returnTo?: string) {
    const verifier = randomString(d.crypto);
    const state = randomString(d.crypto);
    const challenge = await pkceChallenge(verifier, d.crypto.subtle);
    const here = typeof location !== "undefined" && d.location.origin ? location.pathname + location.search : "/";
    const rt = sanitizeReturnTo(returnTo ?? (/^\/(signin|auth\/callback)/.test(here) ? "/" : here));
    d.session.setItem(PKCE_KEY, JSON.stringify({ verifier, state, returnTo: rt }));
    const q = new URLSearchParams({
      response_type: "code",
      client_id: cfg.clientId,
      redirect_uri: redirectUri,
      scope: "openid email", // sub + email are all the app reads; the app client must allow both
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...extra,
    });
    d.location.assign(`${domain}${path}?${q.toString()}`);
  }

  let refreshing: Promise<Tokens> | null = null;
  function refresh(t: Tokens): Promise<Tokens> {
    refreshing ??= (async () => {
      try {
        const res = await form({ grant_type: "refresh_token", client_id: cfg.clientId, refresh_token: t.refreshToken });
        const next = parseTokenResponse(await res.json().catch(() => ({})), d.now(), t.refreshToken);
        writeTokens(next);
        return next;
      } catch {
        clearSession();
        throw new SessionExpiredError();
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  return {
    googleEnabled: cfg.googleEnabled,
    getUser(): AuthUser | null {
      const t = readTokens();
      const p = t && decodeJwtPayload(t.idToken);
      if (!p || typeof p.sub !== "string") return null;
      return { sub: p.sub, email: typeof p.email === "string" ? p.email : "" };
    },
    signIn: () => redirectToAuthorize("/oauth2/authorize"),
    signUp: () => redirectToAuthorize("/signup"),
    signInWithGoogle: () => redirectToAuthorize("/oauth2/authorize", { identity_provider: "Google" }),
    async getIdToken(opts) {
      const t = readTokens();
      if (!t) throw new SessionExpiredError();
      if (!opts?.forceRefresh && t.expiresAt - d.now() > REFRESH_MARGIN_MS) return t.idToken;
      return (await refresh(t)).idToken;
    },
    async handleCallback(search) {
      const q = new URLSearchParams(search);
      let saved: { verifier?: string; state?: string; returnTo?: string } = {};
      try {
        saved = JSON.parse(d.session.getItem(PKCE_KEY) ?? "{}");
      } catch {
        /* ignore */
      }
      const err = q.get("error_description") ?? q.get("error");
      if (err) {
        d.session.removeItem(PKCE_KEY);
        if ((q.get("error_description") ?? "").includes(LINKED_ERR) || err.includes(LINKED_ERR)) {
          if (!d.session.getItem(RETRY_KEY)) {
            d.session.setItem(RETRY_KEY, "1");
            await redirectToAuthorize("/oauth2/authorize", { identity_provider: "Google" }, saved.returnTo);
            return null;
          }
        }
        throw new Error(err);
      }
      const code = q.get("code");
      if (!code || !saved.state || !saved.verifier || q.get("state") !== saved.state) {
        d.session.removeItem(PKCE_KEY);
        throw new Error("Sign-in could not be verified (state mismatch). Please try again.");
      }
      let tokens: Tokens;
      try {
        const res = await form({
          grant_type: "authorization_code",
          client_id: cfg.clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: saved.verifier,
        });
        tokens = parseTokenResponse(await res.json().catch(() => ({})), d.now());
      } catch (e) {
        d.session.removeItem(PKCE_KEY);
        throw e instanceof Error && e.message !== "invalid_grant" ? e : new Error("Sign-in failed. Please try again.");
      }
      writeTokens(tokens);
      d.session.removeItem(PKCE_KEY);
      d.session.removeItem(RETRY_KEY);
      emit();
      return sanitizeReturnTo(saved.returnTo);
    },
    clearSession,
    async signOut() {
      const t = readTokens();
      if (t) {
        try {
          await d.fetch(`${domain}/oauth2/revoke`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: t.refreshToken, client_id: cfg.clientId }).toString(),
          });
        } catch {
          /* best effort */
        }
      }
      clearSession();
      const q = new URLSearchParams({ client_id: cfg.clientId, logout_uri: `${d.location.origin}/` });
      d.location.assign(`${domain}/logout?${q.toString()}`);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
}
