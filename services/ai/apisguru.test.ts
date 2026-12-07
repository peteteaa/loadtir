import { describe, expect, it, vi } from "vitest";
import { SPEC_MAX_BYTES, apisGuruDiscover, providerCandidates } from "./apisguru";

const res = (body: unknown, status = 200) => ({ status, headers: {}, body: typeof body === "string" ? body : JSON.stringify(body), url: "http://x" });
const now = () => new Date("2025-01-01T00:00:00Z");
const SPEC = { openapi: "3.0.0", info: { title: "T" }, servers: [{ url: "https://api.example.com/v2" }], paths: { "/pets": { get: { summary: "list" } } } };

function world(data: string[], apis: Record<string, unknown>, provider = "example.com", specs: Record<string, unknown> = {}) {
  const calls: Array<{ url: string; opts?: any }> = [];
  const fetch = vi.fn(async (url: string, opts?: any) => {
    calls.push({ url, opts });
    if (url === "https://api.apis.guru/v2/providers.json") return res({ data });
    if (url === `https://api.apis.guru/v2/${provider}.json`) return res({ apis });
    if (url in specs) return res(specs[url] as object);
    return res("nope", 404);
  });
  return { fetch, calls };
}
const api = (swaggerUrl: string, info: object = {}) => ({ swaggerUrl, info });
const SW = "https://api.apis.guru/specs/example.com/1/swagger.json";

describe("apisGuruDiscover", () => {
  it("provider candidates go from the full hostname down to the last two labels", () => {
    expect(providerCandidates("api.github.com")).toEqual(["api.github.com", "github.com"]);
    expect(providerCandidates("a.b.example.com")).toEqual(["a.b.example.com", "b.example.com", "example.com"]);
    expect(providerCandidates("example.com")).toEqual(["example.com"]);
    expect(providerCandidates("localhost")).toEqual(["localhost"]);
  });

  it("uses the most specific listed provider", async () => {
    const w = world(["github.com", "api.github.com"], { "api.github.com": api(SW) }, "api.github.com", { [SW]: SPEC });
    const r = await apisGuruDiscover("https://api.github.com", { fetch: w.fetch, now });
    expect(r.doc).not.toBeNull();
    expect(w.calls[1]!.url).toBe("https://api.apis.guru/v2/api.github.com.json");
  });

  it("not listed -> null", async () => {
    const w = world(["other.com"], {});
    const r = await apisGuruDiscover("https://api.example.com", { fetch: w.fetch, now });
    expect(r).toEqual({ doc: null, note: "not in the APIs.guru directory" });
    expect(w.calls).toHaveLength(1);
  });

  it("directory unreachable -> null, never throws", async () => {
    const r = await apisGuruDiscover("https://api.example.com", { fetch: async () => { throw new Error("boom"); }, now });
    expect(r.doc).toBeNull();
  });

  describe("selection order", () => {
    const run = (apis: Record<string, unknown>, specs: Record<string, unknown> = {}) => {
      const w = world(["example.com"], apis, "example.com", specs);
      return apisGuruDiscover("https://api.example.com/v2", { fetch: w.fetch, now });
    };
    const A = "https://api.apis.guru/specs/a.json";
    const B = "https://api.apis.guru/specs/b.json";
    const C = "https://api.apis.guru/specs/c.json";

    it("1. key provider:hostname", async () => {
      const r = await run({ "example.com:other": api(A, { "x-serviceName": "api" }), "example.com:api.example.com": api(B) }, { [A]: SPEC, [B]: SPEC });
      expect(r.note).toContain("example.com:api.example.com");
    });
    it("2. x-origin hostname", async () => {
      const r = await run({ "example.com:x": api(A, { "x-serviceName": "api" }), "example.com:y": api(B, { "x-origin": [{ url: "https://api.example.com/spec" }] }) }, { [A]: SPEC, [B]: SPEC });
      expect(r.note).toContain("example.com:y");
    });
    it("3. a similar service name alone is not enough", async () => {
      const r = await run({ "example.com:x": api(A), "example.com:y": api(B, { "x-serviceName": "api" }) }, { [A]: SPEC, [B]: SPEC });
      expect(r.doc).toBeNull();
    });
    it("4. being the only API listed is not enough", async () => {
      const r = await run({ "example.com:solo": api(A) }, { [A]: SPEC });
      expect(r.doc).toBeNull();
    });
    it("5. the provider's default entry only when the target is that host", async () => {
      expect((await run({ "example.com": api(A), "example.com:x": api(B) }, { [A]: SPEC, [B]: SPEC })).doc).toBeNull();
      const w = world(["example.com"], { "example.com": api(A), "example.com:x": api(B) }, "example.com", { [A]: SPEC, [B]: SPEC });
      const r = await apisGuruDiscover("https://example.com", { fetch: w.fetch, now });
      expect(r.note).toContain("(example.com)");
    });
    it("regression: petstore3.swagger.io must not match swagger.io:generator", async () => {
      const G = "https://api.apis.guru/specs/generator.json";
      const w = world(["swagger.io"], { "swagger.io:generator": api(G, { "x-origin": [{ url: "https://generator.swagger.io/api/swagger.json" }] }) }, "swagger.io", { [G]: SPEC });
      const r = await apisGuruDiscover("https://petstore3.swagger.io", { fetch: w.fetch, now });
      expect(r.doc).toBeNull();
      expect(w.calls.map((c) => c.url)).not.toContain(G);
    });
    it("ambiguous -> null with a count", async () => {
      const r = await run({ "example.com:x": api(A), "example.com:y": api(B) });
      expect(r).toEqual({ doc: null, note: "APIs.guru lists 2 APIs for example.com, none clearly for api.example.com" });
    });
  });

  it("rejects a swaggerUrl outside api.apis.guru without fetching it", async () => {
    for (const bad of ["https://evil.example/spec.json", "http://api.apis.guru/spec.json", "https://api.apis.guru.evil.com/x", "https://api.apis.guru@evil.com/x"]) {
      const w = world(["example.com"], { "example.com": api(bad) }, "example.com", { [bad]: SPEC });
      const r = await apisGuruDiscover("https://example.com", { fetch: w.fetch, now });
      expect(r.doc).toBeNull();
      expect(w.calls.map((c) => c.url)).not.toContain(bad);
    }
  });

  it("fetches the spec with a 20 MB cap and aligns paths to the base URL", async () => {
    const w = world(["example.com"], { "example.com": api(SW) }, "example.com", { [SW]: SPEC });
    const r = await apisGuruDiscover("https://example.com", { fetch: w.fetch, now });
    expect(r.note).toBe("Spec from the APIs.guru directory (example.com).");
    expect(r.doc).toMatchObject({ discoverySource: "apis-guru", specUrl: SW });
    // spec server path /v2 is not part of the base URL, so paths gain the prefix
    expect(r.doc!.endpoints![0]!.path).toBe("/v2/pets");
    expect(w.calls.find((c) => c.url === SW)!.opts).toMatchObject({ timeoutMs: 20_000, maxBytes: SPEC_MAX_BYTES });
    expect(w.calls[0]!.opts).toMatchObject({ timeoutMs: 10_000, maxBytes: 1_000_000 });
  });
});
