import { describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { base64url, cognitoAuth, decodeJwtPayload, parseTokenResponse, pkceChallenge, sanitizeReturnTo, type Tokens } from "./cognito";

function mem() {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}
const jwt = (p: object) => `h.${base64url(new TextEncoder().encode(JSON.stringify(p)))}.s`;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

function setup(fetchImpl: (...a: unknown[]) => Promise<Response>, now = 1_000_000) {
  const local = mem();
  const session = mem();
  const assign = vi.fn();
  const fetchMock = vi.fn(fetchImpl);
  const auth = cognitoAuth(
    { domain: "https://d.example/", clientId: "cid", googleEnabled: true },
    { local, session, fetch: fetchMock as unknown as typeof fetch, crypto: webcrypto as never, location: { origin: "https://app", assign }, now: () => now },
  );
  return { local, session, assign, fetchMock, auth };
}
const tokens = (over: Partial<Tokens> = {}): Tokens => ({ idToken: jwt({ sub: "u1", email: "a@b.c" }), accessToken: "at", refreshToken: "rt", expiresAt: 1_000_000 + 10_000, ...over });

describe("pure helpers", () => {
  it("PKCE matches RFC 7636 appendix B", async () => {
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", webcrypto.subtle)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
  it("sanitizes returnTo", () => {
    for (const bad of ["//evil.com", "/\\evil", "https://x", "", null, undefined, "evil"]) expect(sanitizeReturnTo(bad)).toBe("/");
    expect(sanitizeReturnTo("/tests/1?x=2")).toBe("/tests/1?x=2");
  });
  it("decodes JWT payloads", () => {
    expect(decodeJwtPayload(jwt({ sub: "s", email: "e" }))).toEqual({ sub: "s", email: "e" });
    expect(decodeJwtPayload("garbage")).toBeNull();
  });
  it("parses token responses", () => {
    const r = { id_token: "i", access_token: "a", refresh_token: "r", expires_in: 3600 };
    expect(parseTokenResponse(r, 1000)).toEqual({ idToken: "i", accessToken: "a", refreshToken: "r", expiresAt: 3_601_000 });
    expect(parseTokenResponse({ ...r, refresh_token: undefined }, 0, "old").refreshToken).toBe("old");
    expect(() => parseTokenResponse({ ...r, refresh_token: undefined }, 0)).toThrow();
    expect(() => parseTokenResponse({ error: "invalid_grant" }, 0)).toThrow("invalid_grant");
    expect(() => parseTokenResponse(null, 0)).toThrow();
  });
});

describe("cognitoAuth", () => {
  it("signIn redirects with PKCE params and stores session data", async () => {
    const s = setup(async () => json({}));
    await s.auth.signInWithGoogle();
    const url = new URL(s.assign.mock.calls[0]![0] as string);
    expect(url.origin + url.pathname).toBe("https://d.example/oauth2/authorize");
    const q = url.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe("cid");
    expect(q.get("redirect_uri")).toBe("https://app/auth/callback");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("identity_provider")).toBe("Google");
    const saved = JSON.parse(s.session.m.get("lt.pkce")!);
    expect(q.get("state")).toBe(saved.state);
    expect(q.get("code_challenge")).toBe(await pkceChallenge(saved.verifier, webcrypto.subtle));
    await s.auth.signUp();
    expect((s.assign.mock.calls[1]![0] as string).startsWith("https://d.example/signup?")).toBe(true);
  });

  it("callback rejects mismatched state without calling fetch", async () => {
    const s = setup(async () => json({}));
    s.session.m.set("lt.pkce", JSON.stringify({ verifier: "v", state: "good", returnTo: "/" }));
    await expect(s.auth.handleCallback("?code=c&state=bad")).rejects.toThrow(/state/);
    expect(s.fetchMock).not.toHaveBeenCalled();
    expect(s.session.m.has("lt.pkce")).toBe(false);
  });

  it("callback exchanges the code, stores tokens, returns safe returnTo", async () => {
    const id = jwt({ sub: "u1", email: "a@b.c" });
    const s = setup(async () => json({ id_token: id, access_token: "a", refresh_token: "r", expires_in: 3600 }));
    s.session.m.set("lt.pkce", JSON.stringify({ verifier: "v", state: "st", returnTo: "//evil.com" }));
    expect(await s.auth.handleCallback("?code=abc&state=st")).toBe("/");
    const [url, init] = s.fetchMock.mock.calls[0] as [string, { body: string }];
    expect(url).toBe("https://d.example/oauth2/token");
    const body = new URLSearchParams(init.body);
    expect(Object.fromEntries(body)).toEqual({ grant_type: "authorization_code", client_id: "cid", code: "abc", redirect_uri: "https://app/auth/callback", code_verifier: "v" });
    expect(s.session.m.has("lt.pkce")).toBe(false);
    expect(JSON.parse(s.local.m.get("lt.auth")!).refreshToken).toBe("r");
    expect(s.auth.getUser()).toEqual({ sub: "u1", email: "a@b.c" });
  });

  it("retries Google once on the linked-account error", async () => {
    const s = setup(async () => json({}));
    s.session.m.set("lt.pkce", JSON.stringify({ verifier: "v", state: "st", returnTo: "/tests" }));
    const err = "?error=invalid_request&error_description=" + encodeURIComponent("PreSignUp failed: Already found an entry for username google_123");
    expect(await s.auth.handleCallback(err)).toBeNull();
    expect(s.assign).toHaveBeenCalledTimes(1);
    expect(JSON.parse(s.session.m.get("lt.pkce")!).returnTo).toBe("/tests");
    await expect(s.auth.handleCallback(err)).rejects.toThrow(/Already found/);
    expect(s.assign).toHaveBeenCalledTimes(1);
  });

  it("dedupes concurrent refreshes", async () => {
    const s = setup(async () => json({ id_token: jwt({ sub: "n" }), access_token: "a2", expires_in: 3600 }));
    s.local.m.set("lt.auth", JSON.stringify(tokens()));
    const [a, b] = await Promise.all([s.auth.getIdToken(), s.auth.getIdToken()]);
    expect(a).toBe(b);
    expect(s.fetchMock).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams((s.fetchMock.mock.calls[0] as [string, { body: string }])[1].body).get("grant_type")).toBe("refresh_token");
    expect(JSON.parse(s.local.m.get("lt.auth")!).refreshToken).toBe("rt");
  });

  it("does not refresh a fresh token unless forced", async () => {
    const s = setup(async () => json({ id_token: "new", access_token: "a", expires_in: 3600 }));
    s.local.m.set("lt.auth", JSON.stringify(tokens({ expiresAt: 1_000_000 + 120_000 })));
    expect(await s.auth.getIdToken()).toContain("h.");
    expect(s.fetchMock).not.toHaveBeenCalled();
    expect(await s.auth.getIdToken({ forceRefresh: true })).toBe("new");
  });

  it("refresh failure clears tokens, notifies, throws session-expired", async () => {
    const s = setup(async () => json({ error: "invalid_grant" }, 400));
    s.local.m.set("lt.auth", JSON.stringify(tokens()));
    const notified = vi.fn();
    s.auth.subscribe(notified);
    await expect(s.auth.getIdToken()).rejects.toThrow("Your session expired, sign in again");
    expect(s.local.m.has("lt.auth")).toBe(false);
    expect(notified).toHaveBeenCalled();
    expect(s.auth.getUser()).toBeNull();
  });

  it("signOut revokes (best effort), clears and redirects to logout", async () => {
    const s = setup(async () => { throw new Error("offline"); });
    s.local.m.set("lt.auth", JSON.stringify(tokens()));
    await s.auth.signOut();
    expect(s.local.m.has("lt.auth")).toBe(false);
    expect(s.assign).toHaveBeenCalledWith(`https://d.example/logout?client_id=cid&logout_uri=${encodeURIComponent("https://app/")}`);
  });
});
