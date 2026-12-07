import { describe, expect, it, vi } from "vitest";
import { LlmError, LlmNotConfigured, type LlmProvider } from "@lt/shared/llm";
import { verifyBudget } from "./ai-endpoints";
import { extractHtml, htmlToText, siteDiscover, siteDomain, type SiteDeps } from "./site-discovery";

const BASE = "https://api.example.com/v1";
const now = () => new Date("2025-01-01T00:00:00Z");
const SPEC = JSON.stringify({ openapi: "3.0.0", info: { title: "S" }, paths: { "/things": { get: { summary: "list" } } } });
const html = (body: string) => ({ status: 200, headers: { "content-type": "text/html" }, body, url: "" });
const plain = (body: string, ct = "text/plain") => ({ status: 200, headers: { "content-type": ct }, body, url: "" });
const nf = { status: 404, headers: {}, body: "nope", url: "" };

type Routes = Record<string, { status: number; headers: Record<string, string>; body: string; url: string } | Error>;
function fake(routes: Routes) {
  const urls: string[] = [];
  const fetch: SiteDeps["fetch"] = async (url) => {
    urls.push(url);
    const r = routes[url];
    if (r instanceof Error) throw r;
    return r ? { ...r, url } : nf;
  };
  return { fetch, urls };
}
const mkProvider = (impl: LlmProvider["generateJson"] = async () => ({ endpoints: [] })) => {
  const gen = vi.fn(impl);
  const p: LlmProvider = { generateJson: gen, generateText: async () => "", generateGrounded: async () => ({ text: "", sources: [] }) };
  return { p, gen };
};
const far = () => Date.now() + 100_000;
const run = (routes: Routes, extra: Partial<SiteDeps> = {}, base = BASE) => {
  const f = fake(routes);
  return siteDiscover(base, { fetch: f.fetch, now, deadline: far(), ...extra }).then((r) => ({ ...r, urls: f.urls }));
};

describe("siteDiscover spec links", () => {
  it("API catalog service-desc", async () => {
    const r = await run({
      "https://api.example.com/.well-known/api-catalog": plain(JSON.stringify({ linkset: [{ anchor: "x", "service-desc": [{ href: "/specs/api.json" }], "service-doc": [{ href: "/docs" }] }] }), "application/linkset+json"),
      "https://api.example.com/specs/api.json": plain(SPEC),
    });
    expect(r.doc).toMatchObject({ discoverySource: "site-link", specUrl: "https://api.example.com/specs/api.json" });
    expect(r.note).toBe("Spec found via the site's API catalog at https://api.example.com/specs/api.json.");
  });

  it('homepage <link rel="service-desc">', async () => {
    const r = await run({ [BASE]: html('<html><head><link rel="service-desc" href="/v1/spec.json"></head></html>'), "https://api.example.com/v1/spec.json": plain(SPEC) });
    expect(r.doc).toMatchObject({ discoverySource: "site-link", specUrl: "https://api.example.com/v1/spec.json" });
    expect(r.note).toContain("a link on the homepage");
  });

  it("link type application/openapi+json", async () => {
    const r = await run({ [BASE]: html('<link type="application/openapi+json" href="/o.json">'), "https://api.example.com/o.json": plain(SPEC) });
    expect(r.doc?.specUrl).toBe("https://api.example.com/o.json");
  });

  it("Swagger UI url: and urls: [{url}]", async () => {
    const a = await run({ [BASE]: html('<script>SwaggerUIBundle({ url: "/api/spec.json", dom_id: "#x" })</script>'), "https://api.example.com/api/spec.json": plain(SPEC) });
    expect(a.doc?.specUrl).toBe("https://api.example.com/api/spec.json");
    expect(a.note).toContain("the Swagger UI/Redoc page");
    const b = await run({ [BASE]: html("<script>SwaggerUIBundle({ urls: [{ url: '/v2.json', name: 'v2' }] })</script>"), "https://api.example.com/v2.json": plain(SPEC) });
    expect(b.doc?.specUrl).toBe("https://api.example.com/v2.json");
  });

  it("Redoc spec-url, Redoc.init, and Scalar data-url", async () => {
    for (const page of ['<redoc spec-url="/r.json"></redoc>', '<script>Redoc.init("/r.json", {})</script>', '<script id="api-reference" data-url="/r.json"></script>']) {
      const r = await run({ [BASE]: html(page), "https://api.example.com/r.json": plain(SPEC) });
      expect(r.doc?.specUrl).toBe("https://api.example.com/r.json");
    }
  });

  it("an <a href> to openapi.yaml", async () => {
    const yaml = "openapi: 3.0.0\ninfo: {title: Y, version: '1'}\npaths:\n  /y:\n    get:\n      summary: y\n";
    const r = await run({ [BASE]: html('<a href="https://api.example.com/downloads/openapi.yaml">Download</a>'), "https://api.example.com/downloads/openapi.yaml": plain(yaml) });
    expect(r.doc?.specUrl).toBe("https://api.example.com/downloads/openapi.yaml");
  });

  it("ignores foreign-site links but accepts the same site domain", async () => {
    const f = fake({
      [BASE]: html('<link rel="service-desc" href="https://evil.test/openapi.json"><link rel="service-desc" href="https://notexample.com/o.json"><a href="https://docs.example.com/openapi.json">x</a>'),
      "https://docs.example.com/openapi.json": plain(SPEC),
    });
    const r = await siteDiscover(BASE, { fetch: f.fetch, now, deadline: far() });
    expect(f.urls.some((u) => u.includes("evil.test") || u.includes("notexample"))).toBe(false);
    expect(r.doc?.specUrl).toBe("https://docs.example.com/openapi.json");
  });

  it("ignores a non-HTML homepage", async () => {
    const f = fake({ [BASE]: plain('{"a":"<link rel=\\"service-desc\\" href=\\"/s.json\\">"}', "application/json"), "https://api.example.com/s.json": plain(SPEC) });
    const r = await siteDiscover(BASE, { fetch: f.fetch, now, deadline: far() });
    expect(r.doc).toBeNull();
    expect(f.urls).not.toContain("https://api.example.com/s.json");
  });

  it("accepts HTML with no content-type when the body starts with <", async () => {
    const r = await run({ [BASE]: { status: 200, headers: {}, body: "\n  <html><link rel='service-desc' href='/s.json'>", url: "" }, "https://api.example.com/s.json": plain(SPEC) });
    expect(r.doc?.specUrl).toBe("https://api.example.com/s.json");
  });

  it("llms.txt link to a spec", async () => {
    const r = await run({ "https://api.example.com/llms.txt": plain("# Example\n- [OpenAPI](https://api.example.com/spec/openapi.json)\n- [Other](https://other.test/openapi.json)"), "https://api.example.com/spec/openapi.json": plain(SPEC) });
    expect(r.doc?.specUrl).toBe("https://api.example.com/spec/openapi.json");
    expect(r.note).toContain("llms.txt");
  });

  it("caps spec attempts at 4", async () => {
    const links = [1, 2, 3, 4, 5, 6].map((i) => `<link rel="service-desc" href="/s${i}.json">`).join("");
    const r = await run({ [BASE]: html(links) });
    expect(r.urls.filter((u) => /\/s\d\.json$/.test(u))).toHaveLength(4);
  });

  it("a network error on the target stops further site fetches", async () => {
    const r = await run({ "https://api.example.com/.well-known/api-catalog": new Error("ECONNREFUSED") });
    expect(r.urls).toEqual(["https://api.example.com/.well-known/api-catalog"]);
    expect(r.doc).toBeNull();
  });

  it("passes timeout and size options", async () => {
    const opts: unknown[] = [];
    await siteDiscover(BASE, { fetch: async (_u, o) => (opts.push(o), nf), now, deadline: far() });
    expect(opts[0]).toEqual({ timeoutMs: 5000, maxBytes: 1_000_000 });
  });
});

describe("siteDiscover docs text", () => {
  const long = "x ".repeat(150);
  const docsPage = `<html><head><style>.a{color:red}</style><script>SECRET_SCRIPT()</script></head><body><h1>API &amp; docs</h1><p>GET /things lists things</p>${long}</body></html>`;
  const routes: Routes = {
    [BASE]: html('<a href="/docs/api">API reference</a>'),
    "https://api.example.com/docs/api": html(docsPage),
    "https://api.example.com/v1/things": plain("[]"),
  };
  const good = async () => ({ endpoints: [{ method: "GET", path: "/things", summary: "List", auth: null, requestBodyExample: null }, { method: "POST", path: "/things", summary: "Make", auth: "Bearer", requestBodyExample: { a: 1 } }] });

  it("one generateJson call with stripped text; result validated and verified", async () => {
    const { p, gen } = mkProvider(good);
    const r = await run(routes, { provider: p });
    expect(gen).toHaveBeenCalledTimes(1);
    const req = gen.mock.calls[0]![0];
    expect(req.prompt).toContain("GET /things lists things");
    expect(req.prompt).toContain("API & docs");
    expect(req.prompt).not.toContain("SECRET_SCRIPT");
    expect(req.prompt).not.toContain("color:red");
    expect(req.system).toMatch(/untrusted/);
    expect(r.doc).toMatchObject({ discoverySource: "ai-docs", specUrl: null, searchSources: [{ title: null, url: "https://api.example.com/docs/api" }] });
    const [get, post] = r.doc!.endpoints!;
    expect(get).toMatchObject({ source: "ai-docs", verified: true, path: "/things" });
    expect(post).toMatchObject({ source: "ai-docs", verified: null, method: "POST" });
    expect(r.note).toMatch(/^Endpoints read from the site's docs \(1 page\(s\)\): 2 found/);
  });

  it("accepts a provider factory; LlmNotConfigured -> null", async () => {
    const { p, gen } = mkProvider(good);
    expect((await run(routes, { provider: () => p })).doc).not.toBeNull();
    expect(gen).toHaveBeenCalledTimes(1);
    const r = await run(routes, { provider: () => { throw new LlmNotConfigured(); } });
    expect(r.doc).toBeNull();
  });

  it("includes llms.txt text and its docs links", async () => {
    const { p, gen } = mkProvider(good);
    await run({ "https://api.example.com/llms.txt": plain("LLMSTXT " + long + "\n[Guide](https://api.example.com/guide)"), "https://api.example.com/guide": plain("GUIDE_BODY " + long), "https://api.example.com/v1/things": plain("[]") }, { provider: p });
    const prompt = gen.mock.calls[0]![0].prompt;
    expect(prompt).toContain("LLMSTXT");
    expect(prompt).toContain("GUIDE_BODY");
  });

  it("under 200 chars -> no LLM call", async () => {
    const { p, gen } = mkProvider(good);
    const r = await run({ [BASE]: html('<a href="/docs">Docs</a>'), "https://api.example.com/docs": html("<p>tiny</p>") }, { provider: p });
    expect(gen).not.toHaveBeenCalled();
    expect(r.doc).toBeNull();
  });

  it("no provider -> null", async () => {
    const r = await run(routes);
    expect(r.doc).toBeNull();
    expect(r.note).toMatch(/no AI key/);
  });

  it("LlmError -> null; bad output -> null", async () => {
    const e = await run(routes, { provider: mkProvider(async () => { throw new LlmError("quota"); }).p });
    expect(e.doc).toBeNull();
    for (const v of ["junk", null, { endpoints: "x" }, { endpoints: [{ method: "GET", path: "//evil" }] }]) {
      const r = await run(routes, { provider: mkProvider(async () => v).p });
      expect(r.doc).toBeNull();
    }
  });

  it("deadline too short -> no LLM call", async () => {
    const { p, gen } = mkProvider(good);
    const r = await run(routes, { provider: p, deadline: Date.now() + 50_000 });
    expect(gen).not.toHaveBeenCalled();
    expect(r.doc).toBeNull();
  });

  it("never throws", async () => {
    const f = { fetch: (async () => { throw new TypeError("x"); }) as SiteDeps["fetch"], now, deadline: far() };
    await expect(siteDiscover(BASE, f)).resolves.toMatchObject({ doc: null });
    await expect(siteDiscover("not a url", f)).resolves.toMatchObject({ doc: null });
    await expect(siteDiscover(BASE, { ...f, fetch: (async () => ({ status: 200, headers: {}, body: null })) as never })).resolves.toMatchObject({ doc: null });
  });
});

describe("siteDomain", () => {
  it("is the registrable domain, not a public suffix", () => {
    expect(siteDomain("api.example.com")).toBe("example.com");
    expect(siteDomain("example.com")).toBe("example.com");
    expect(siteDomain("api.example.co.uk")).toBe("example.co.uk");
    expect(siteDomain("example.co.uk")).toBe("example.co.uk");
    expect(siteDomain("shop.example.com.au")).toBe("example.com.au");
    expect(siteDomain("API.Example.COM.")).toBe("example.com");
  });
  it("leaves IP addresses and single-label hosts alone", () => {
    expect(siteDomain("203.0.113.7")).toBe("203.0.113.7");
    expect(siteDomain("[2001:db8::1]")).toBe("[2001:db8::1]");
    expect(siteDomain("localhost")).toBe("localhost");
  });
});

describe("helpers", () => {
  it("htmlToText strips blocks, decodes entities, collapses blanks", () => {
    const t = htmlToText("<script>x()</script><svg><path/></svg><p>a &lt;b&gt; &#65;&#x42; &quot;q&quot; &#39;s&#39;&nbsp;z</p><p></p><p></p><p></p><pre>c</pre>");
    expect(t).toBe("a <b> AB \"q\" 's' z\n\nc");
  });
  it("extractHtml finds docs links by href or text", () => {
    const h = extractHtml('<a href="/pricing">Developers</a><a href="/about">About</a><a href="/docs/start">Start</a>');
    expect(h.docs).toEqual(["/pricing", "/docs/start"]);
  });
  it("verification budget is min(30s, remaining - 5s) and null under 2s", () => {
    expect(verifyBudget(Date.now() + 100_000)).toBe(30_000);
    expect(verifyBudget(Date.now() + 20_000)!).toBeLessThanOrEqual(15_000);
    expect(verifyBudget(Date.now() + 6_000)).toBeNull();
    expect(verifyBudget(undefined)).toBe(30_000);
  });
});
