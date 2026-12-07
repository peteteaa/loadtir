import { describe, expect, it, vi } from "vitest";
import { LlmError, type LlmProvider } from "@lt/shared/llm";
import { searchDiscover } from "./search-discovery";

const res = (status: number, body = "") => ({ status, headers: {}, body, url: "http://x" });
const sources = [{ title: "Docs", url: "https://docs.example.com" }];
const provider = (text: string): LlmProvider => ({
  generateJson: async () => ({}),
  generateText: async () => "",
  generateGrounded: async () => ({ text, sources }),
});
const BASE = "https://api.example.com/v1";
const now = () => new Date("2025-01-01T00:00:00Z");
const run = (text: string, fetchImpl: (u: string, o?: any) => Promise<any> = async () => res(200), base = BASE) =>
  searchDiscover(base, { provider: provider(text), fetch: fetchImpl, now });
const ep = (method: string, path: string, extra: object = {}) => ({ method, path, summary: "s", auth: null, requestBodyExample: null, ...extra });
const json = (endpoints: unknown[], specUrl: string | null = null) => JSON.stringify({ specUrl, endpoints });

describe("searchDiscover parsing", () => {
  it("parses a fenced block and bare JSON", async () => {
    const body = json([ep("GET", "/items/{id}"), ep("POST", "/items", { requestBodyExample: { a: 1 } })]);
    for (const text of ["Here you go:\n```json\n" + body + "\n```\nbye", "prose " + body + " trailing"]) {
      const r = await run(text);
      expect(r.doc!.endpoints).toHaveLength(2);
      const [get, post] = r.doc!.endpoints!;
      expect(get).toMatchObject({ source: "ai-search", verified: true, parameters: [{ name: "id", in: "path", required: true, type: null, example: null }] });
      expect(post).toMatchObject({ verified: null, requestBody: { contentType: "application/json", example: { a: 1 }, json: true } });
      expect(r.doc!.specUrl).toBeNull();
      expect(r.doc!.searchSources).toEqual(sources);
      expect(r.doc!.searchNote).toBe(r.note);
    }
  });

  it("drops invalid, duplicate and foreign paths; strips query strings", async () => {
    const r = await run(
      json([
        ep("GET", "/ok?x=1"),
        ep("GET", "/ok"),
        ep("TRACE", "/t"),
        ep("GET", "//evil.com/x"),
        ep("GET", "no-slash"),
        ep("GET", "/a b"),
        ep("GET", "/" + "x".repeat(600)),
        ep("GET", "/../../etc"),
        ep("POST", "/ok"),
      ]),
    );
    expect(r.doc!.endpoints!.map((e) => `${e.method} ${e.path}`)).toEqual(["GET /ok", "POST /ok"]);
  });

  it("drops an off-base-path endpoint during verification without fetching", async () => {
    const f = vi.fn(async (_u: string, _o?: unknown) => res(200));
    const r = await run(json([ep("GET", "/../v2/x"), ep("GET", "/fine")]), f);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0]![0]).toBe("https://api.example.com/v1/fine");
    expect(r.doc!.endpoints!.map((e) => e.path)).toEqual(["/fine"]);
  });

  it("caps at 40 endpoints, 15 verifications, and trims text", async () => {
    const eps = Array.from({ length: 60 }, (_, i) => ep("GET", `/e${i}`, { summary: "s".repeat(300), auth: "a".repeat(300) }));
    const f = vi.fn(async (_u: string, _o?: unknown) => res(200));
    const r = await run(json(eps), f);
    expect(r.doc!.endpoints).toHaveLength(40);
    expect(f).toHaveBeenCalledTimes(15);
    expect(r.doc!.endpoints!.filter((e) => e.verified === true)).toHaveLength(15);
    expect(r.doc!.endpoints![0]!.summary).toHaveLength(200);
    expect(r.doc!.endpoints![0]!.auth![0]).toHaveLength(160);
  });

  it("drops oversized request body examples", async () => {
    const r = await run(json([ep("POST", "/big", { requestBodyExample: { x: "y".repeat(5000) } })]));
    expect(r.doc!.endpoints![0]!.requestBody).toBeNull();
  });
});

describe("searchDiscover verification", () => {
  it("applies the status table", async () => {
    const status: Record<string, number> = { "/ok": 200, "/auth": 401, "/gone": 404, "/nomethod": 405, "/redir": 302 };
    const f = vi.fn(async (u: string, _o?: unknown) => res(status[new URL(u).pathname.replace("/v1", "")]!));
    const r = await run(json([ep("GET", "/ok"), ep("GET", "/auth"), ep("GET", "/gone"), ep("GET", "/nomethod"), ep("GET", "/redir"), ep("DELETE", "/ok")]), f);
    const by = Object.fromEntries(r.doc!.endpoints!.map((e) => [`${e.method} ${e.path}`, e]));
    expect(Object.keys(by)).toEqual(["GET /ok", "GET /auth", "GET /redir", "DELETE /ok"]);
    expect(by["GET /ok"]!.verified).toBe(true);
    expect(by["GET /auth"]!.auth![0]).toContain("Needs credentials");
    expect(by["GET /redir"]!.verified).toBe(true);
    expect(by["DELETE /ok"]!.verified).toBeNull();
    expect(f.mock.calls[0]).toEqual(["https://api.example.com/v1/ok", { timeoutMs: 5000, maxBytes: 65536 }]);
    expect(r.note).toContain("2 removed");
  });

  it("keeps declared auth on 401", async () => {
    const r = await run(json([ep("GET", "/a", { auth: "Bearer token" })]), async () => res(401));
    expect(r.doc!.endpoints![0]!.auth).toEqual(["Bearer token"]);
  });

  it("treats a 'larger than' error as verified", async () => {
    const r = await run(json([ep("GET", "/big")]), async () => {
      throw new Error("response larger than 65536 bytes");
    });
    expect(r.doc!.endpoints![0]!.verified).toBe(true);
  });

  it("stops verifying after a network error", async () => {
    const f = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    const r = await run(json([ep("GET", "/a"), ep("GET", "/b")]), f);
    expect(f).toHaveBeenCalledTimes(1);
    expect(r.doc!.endpoints!.map((e) => e.verified)).toEqual([null, null]);
  });

  it("returns null when every endpoint 404s", async () => {
    const r = await run(json([ep("GET", "/a")]), async () => res(404));
    expect(r.doc).toBeNull();
    expect(r.note).toBeTruthy();
  });
});

describe("searchDiscover spec URL and failures", () => {
  const spec = JSON.stringify({ openapi: "3.0.0", info: { title: "T" }, paths: { "/p": { get: { responses: { 200: { description: "ok" } } } } } });
  it("uses a suggested spec and notes it", async () => {
    const f = vi.fn(async (u: string) => (u === "https://api.example.com/spec.json" ? res(200, spec) : res(404)));
    const r = await run(json([ep("GET", "/ignored")], "https://api.example.com/spec.json"), f);
    expect(r.doc!.specUrl).toBe("https://api.example.com/spec.json");
    expect(r.doc!.endpoints!.map((e) => e.path)).toContain("/p");
    expect(r.doc!.searchNote).toBe("Spec found by Gemini web search at https://api.example.com/spec.json.");
    expect(r.doc!.searchSources).toEqual(sources);
  });

  it("falls through to the endpoint list when the spec is unusable", async () => {
    const f = async (u: string) => (u.endsWith("spec.json") ? res(404) : res(200));
    const r = await run(json([ep("GET", "/x")], "https://api.example.com/spec.json"), f);
    expect(r.doc!.specUrl).toBeNull();
    expect(r.doc!.endpoints![0]!.path).toBe("/x");
  });

  it("returns null on quota errors, garbage and provider crashes, never throwing", async () => {
    const failing: LlmProvider = { ...provider(""), generateGrounded: async () => { throw new LlmError("The AI provider's quota for Google Search is used up"); } };
    const crashing: LlmProvider = { ...provider(""), generateGrounded: async () => { throw new TypeError("boom"); } };
    for (const p of [failing, crashing]) {
      const r = await searchDiscover(BASE, { provider: p, fetch: async () => res(200), now });
      expect(r.doc).toBeNull();
      expect(r.note).toBeTruthy();
    }
    for (const text of ["no json at all", "{not json}", "[1,2]", json([]), json([ep("TRACE", "/x")])]) {
      const r = await run(text);
      expect(r.doc).toBeNull();
    }
  });
});
