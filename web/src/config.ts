import type { WebRuntimeConfig } from "@lt/shared/api";

export interface AppConfig {
  apiMode: "mock" | "http";
  apiUrl: string;
  auth: { mode: "mock" } | { mode: "cognito"; domain: string; clientId: string; googleEnabled: boolean };
  turnstileSiteKey: string | null;
}

export interface EnvVars {
  VITE_API?: string;
  VITE_API_URL?: string;
  VITE_AUTH?: string;
  VITE_TURNSTILE_SITE_KEY?: string;
  VITE_COGNITO_DOMAIN?: string;
  VITE_COGNITO_CLIENT_ID?: string;
  VITE_COGNITO_GOOGLE?: string;
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Strict validation of /config.json; unknown fields are ignored. Returns null when invalid. */
export function parseRuntimeConfig(raw: unknown): WebRuntimeConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!isStr(r.apiUrl)) return null;
  let auth: WebRuntimeConfig["auth"];
  if (r.auth === null) auth = null;
  else if (typeof r.auth === "object" && r.auth !== undefined) {
    const a = r.auth as Record<string, unknown>;
    if (!isStr(a.domain) || !isStr(a.clientId) || typeof a.googleEnabled !== "boolean") return null;
    auth = { domain: a.domain, clientId: a.clientId, googleEnabled: a.googleEnabled };
  } else return null;
  if (r.turnstileSiteKey !== null && !isStr(r.turnstileSiteKey)) return null;
  return { apiUrl: r.apiUrl, auth, turnstileSiteKey: r.turnstileSiteKey };
}

export function fromRuntime(c: WebRuntimeConfig): AppConfig {
  return {
    apiMode: "http",
    apiUrl: c.apiUrl,
    auth: c.auth ? { mode: "cognito", ...c.auth } : { mode: "mock" },
    turnstileSiteKey: c.turnstileSiteKey,
  };
}

export function fromEnv(env: EnvVars): AppConfig {
  const apiMode = !env.VITE_API || env.VITE_API === "mock" ? "mock" : "http";
  let auth: AppConfig["auth"] = { mode: "mock" };
  if (env.VITE_AUTH === "cognito") {
    if (!env.VITE_COGNITO_DOMAIN || !env.VITE_COGNITO_CLIENT_ID) {
      throw new Error("VITE_AUTH=cognito requires VITE_COGNITO_DOMAIN and VITE_COGNITO_CLIENT_ID");
    }
    auth = {
      mode: "cognito",
      domain: env.VITE_COGNITO_DOMAIN,
      clientId: env.VITE_COGNITO_CLIENT_ID,
      googleEnabled: env.VITE_COGNITO_GOOGLE === "true",
    };
  }
  return { apiMode, apiUrl: env.VITE_API_URL ?? "", auth, turnstileSiteKey: env.VITE_TURNSTILE_SITE_KEY || null };
}

/** Fetches /config.json; any failure (404, network, non-JSON 200 from the dev server, bad shape) falls back to env. */
export async function loadConfig(fetchFn: typeof fetch, env: EnvVars): Promise<AppConfig> {
  try {
    const res = await fetchFn("/config.json", { cache: "no-store" });
    if (res.ok) {
      const parsed = parseRuntimeConfig(await res.json());
      if (parsed) return fromRuntime(parsed);
    }
  } catch {
    /* missing or invalid: fall back */
  }
  return fromEnv(env);
}

let current: AppConfig | null = null;

export async function initConfig(): Promise<AppConfig> {
  current = await loadConfig((...a) => fetch(...a), import.meta.env);
  return current;
}

export function getConfig(): AppConfig {
  if (!current) throw new Error("Config not loaded yet");
  return current;
}
