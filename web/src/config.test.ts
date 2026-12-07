import { describe, expect, it } from "vitest";
import { loadConfig, parseRuntimeConfig } from "./config";

const good = { apiUrl: "https://api.x", auth: { domain: "https://d", clientId: "c", googleEnabled: true }, turnstileSiteKey: "k", extra: 1 };
const resp = (body: string, status = 200) => async () => new Response(body, { status });

describe("config", () => {
  it("uses config.json when valid (ignoring unknown fields)", async () => {
    const c = await loadConfig(resp(JSON.stringify(good)) as typeof fetch, { VITE_API: "mock" });
    expect(c).toEqual({
      apiMode: "http",
      apiUrl: "https://api.x",
      auth: { mode: "cognito", domain: "https://d", clientId: "c", googleEnabled: true },
      turnstileSiteKey: "k",
    });
  });
  it("auth null means mock auth", async () => {
    const c = await loadConfig(resp(JSON.stringify({ ...good, auth: null })) as typeof fetch, {});
    expect(c.auth).toEqual({ mode: "mock" });
    expect(c.apiMode).toBe("http");
  });
  it("falls back to env on 404, html, network error, invalid shape", async () => {
    const env = { VITE_API: "http", VITE_API_URL: "https://env", VITE_TURNSTILE_SITE_KEY: "t" };
    const expected = { apiMode: "http", apiUrl: "https://env", auth: { mode: "mock" }, turnstileSiteKey: "t" };
    for (const f of [resp("nope", 404), resp("<!doctype html>"), async () => { throw new Error("net"); }, resp(JSON.stringify({ apiUrl: 1 }))]) {
      expect(await loadConfig(f as typeof fetch, env)).toEqual(expected);
    }
  });
  it("env defaults to mock and parses cognito vars", async () => {
    const f = resp("", 404) as typeof fetch;
    expect(await loadConfig(f, {})).toEqual({ apiMode: "mock", apiUrl: "", auth: { mode: "mock" }, turnstileSiteKey: null });
    const c = await loadConfig(f, { VITE_AUTH: "cognito", VITE_COGNITO_DOMAIN: "https://d", VITE_COGNITO_CLIENT_ID: "c", VITE_COGNITO_GOOGLE: "true" });
    expect(c.auth).toEqual({ mode: "cognito", domain: "https://d", clientId: "c", googleEnabled: true });
    await expect(loadConfig(f, { VITE_AUTH: "cognito" })).rejects.toThrow();
  });
  it("validates strictly", () => {
    expect(parseRuntimeConfig({ ...good, auth: { domain: "d", clientId: "c" } })).toBeNull();
    expect(parseRuntimeConfig({ ...good, turnstileSiteKey: undefined })).toBeNull();
    expect(parseRuntimeConfig(null)).toBeNull();
  });
});
