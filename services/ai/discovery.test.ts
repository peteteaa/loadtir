import { existsSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PutObjectCommand } from "@aws-sdk/client-s3";
import type { PlanningInput } from "@lt/shared/contracts";
import { safeFetch, type SafeFetchResponse } from "../lib/safe-fetch";
import { alignEndpointPaths, makeHandler, type DiscoveryDeps, type DiscoveryDoc } from "./discovery";
import type { DocEndpoint } from "./discovery-doc";
import { LlmError, LlmNotConfigured, type LlmProvider } from "@lt/shared/llm";
import { normalizeOpenApi, parseSpecText } from "./openapi";

const DEMO_SERVER = fileURLToPath(new URL("../../demo-target/src/server.ts", import.meta.url));
const hasDemo = existsSync(DEMO_SERVER);
type DemoServer = { server: Server; close(): Promise<void> };
type CreateDemoServer = (opts?: { latencyScale?: number; mcpJsonResponse?: boolean }) => DemoServer;

function makeDeps(fetchImpl?: DiscoveryDeps["fetch"], allowPrivateNetworks = false) {
  const puts: Array<{ Bucket?: string; Key?: string; Body?: string; ContentType?: string }> = [];
  const deps: DiscoveryDeps = {
    s3: { send: async (cmd: PutObjectCommand) => void puts.push(cmd.input as never) },
    bucket: "b",
    fetch: fetchImpl ?? ((url, opts) => safeFetch(url, { ...opts, allowPrivateNetworks })),
    now: () => new Date("2025-01-01T00:00:00Z"),
  };
  return { deps, puts, doc: () => JSON.parse(puts[0]!.Body!) as DiscoveryDoc };
}

const input = (kind: "rest" | "mcp", baseUrl: string, specUrl: string | null): PlanningInput => ({
  testId: "t1",
  goal: "g",
  target: { id: "x", kind, baseUrl, specUrl },
});

const fakeRes = (body: string, status = 200) => ({ status, headers: {}, body, url: "http://x" });

describe.skipIf(!hasDemo)("discovery against the demo target", () => {
  const servers: DemoServer[] = [];
  const urls: string[] = [];
  beforeAll(async () => {
    const { createDemoServer } = (await import(/* @vite-ignore */ DEMO_SERVER)) as { createDemoServer: CreateDemoServer };
    for (const mcpJsonResponse of [false, true]) {
      const demo = createDemoServer({ mcpJsonResponse });
      await new Promise<void>((r) => demo.server.listen(0, "127.0.0.1", r));
      servers.push(demo);
      urls.push(`http://127.0.0.1:${(demo.server.address() as AddressInfo).port}`);
    }
  });
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.close()));
  });

  it("REST: normalizes the OpenAPI spec", async () => {
    const t = makeDeps(undefined, true);
    const out = await makeHandler(() => t.deps)(input("rest", urls[0]!, `${urls[0]}/openapi.json`));
    expect(out.discoveryKey).toBe("discovery/t1.json");
    expect(t.puts[0]!.ContentType).toBe("application/json");
    expect(t.puts[0]!.Bucket).toBe("b");
    const doc = t.doc();
    expect(out.endpointCount).toBe(doc.endpoints!.length);
    const find = (m: string, p: string) => doc.endpoints!.find((e) => e.method === m && e.path === p)!;
    expect(find("GET", "/products").parameters.map((p) => p.name)).toEqual(["limit", "offset"]);
    expect(find("GET", "/reports/sales").parameters[0]).toMatchObject({ name: "days", in: "query", required: false, type: "integer", example: 7 });
    expect(find("GET", "/products/{id}").parameters[0]).toMatchObject({ in: "path", required: true });
    expect(find("POST", "/cart/items").requestBody).toEqual({ contentType: "application/json", json: true, example: { productId: 7, quantity: 2 } });
    expect(doc.title).toBe("LoadTester Demo Target");
  });

  it("MCP: lists tools in SSE mode and JSON mode", async () => {
    for (const url of urls) {
      const t = makeDeps(undefined, true);
      const out = await makeHandler(() => t.deps)(input("mcp", `${url}/mcp`, null));
      const doc = t.doc();
      expect(doc.kind).toBe("mcp");
      const names = doc.tools!.map((x) => x.name);
      expect(names).toEqual(expect.arrayContaining(["search_products", "get_product", "generate_report"]));
      expect(out.endpointCount).toBe(names.length);
      expect(doc.tools![0]!.inputSchema).toMatchObject({ type: "object" });
    }
  });
});

describe("discovery failures", () => {
  it("spec 404 -> DiscoveryFailed with the status", async () => {
    const t = makeDeps(async () => fakeRes("nope", 404));
    await expect(makeHandler(() => t.deps)(input("rest", "https://a.example", "https://a.example/spec"))).rejects.toMatchObject({
      name: "DiscoveryFailed",
      message: "Couldn't fetch the OpenAPI spec (HTTP 404)",
    });
  });
  it("private specUrl is blocked by default safeFetch", async () => {
    const t = makeDeps();
    await expect(makeHandler(() => t.deps)(input("rest", "http://127.0.0.1:1", "http://127.0.0.1:1/openapi.json"))).rejects.toMatchObject({ name: "DiscoveryFailed" });
    expect(t.puts).toHaveLength(0);
  });
  it("missing specUrl, empty paths, non-spec", async () => {
    const t = makeDeps(async () => fakeRes('{"openapi":"3.0.0","paths":{}}'));
    const h = makeHandler(() => t.deps);
    await expect(h(input("rest", "https://a.example", null))).resolves.toMatchObject({ endpointCount: 0 });
    expect(t.doc()).toMatchObject({ kind: "rest", endpoints: [], specUrl: null });
    await expect(h(input("rest", "https://a.example", "https://a.example/s"))).rejects.toMatchObject({ message: "The spec has no usable endpoints" });
    const t2 = makeDeps(async () => fakeRes("[1,2]"));
    await expect(makeHandler(() => t2.deps)(input("rest", "https://a.example", "https://a.example/s"))).rejects.toMatchObject({ name: "DiscoveryFailed" });
  });
  it("MCP: unanswered initialize and JSON-RPC errors", async () => {
    const t = makeDeps(async () => fakeRes("", 200));
    await expect(makeHandler(() => t.deps)(input("mcp", "https://m.example/mcp", null))).rejects.toMatchObject({
      name: "DiscoveryFailed",
      message: "The MCP server didn't answer initialize",
    });
    const t2 = makeDeps(async (_u, o) => {
      const id = JSON.parse(o!.body!).id;
      return fakeRes(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -1, message: "bad" } }));
    });
    await expect(makeHandler(() => t2.deps)(input("mcp", "https://m.example/mcp", null))).rejects.toMatchObject({ name: "DiscoveryFailed" });
  });
});

describe("spec probing when specUrl is null", () => {
  const SPEC = JSON.stringify({ openapi: "3.0.0", info: { title: "P" }, paths: { "/things": { get: { summary: "list" } } } });
  const SIX = ["/openapi.json", "/swagger.json", "/v3/api-docs", "/openapi.yaml", "/swagger/v1/swagger.json", "/api-docs"];
  const recorder = (hit: (url: string) => ReturnType<typeof fakeRes>) => {
    const urls: string[] = [];
    const fetch: DiscoveryDeps["fetch"] = async (url) => {
      urls.push(url);
      return hit(url);
    };
    return { urls, fetch };
  };

  it("finds the spec at /swagger.json after /openapi.json 404s", async () => {
    const r = recorder((u) => (u.endsWith("/swagger.json") ? fakeRes(SPEC) : fakeRes("nope", 404)));
    const t = makeDeps(r.fetch);
    const out = await makeHandler(() => t.deps)(input("rest", "https://a.example", null));
    expect(out.endpointCount).toBe(1);
    expect(r.urls).toEqual(["https://a.example/openapi.json", "https://a.example/swagger.json"]);
    expect(t.doc().kind).toBe("rest");
    expect(t.doc().specUrl).toBe("https://a.example/swagger.json");
  });

  it("an explicit spec URL is recorded in the doc", async () => {
    const t = makeDeps(async () => fakeRes(SPEC));
    await makeHandler(() => t.deps)(input("rest", "https://a.example", "https://a.example/s"));
    expect(t.doc().specUrl).toBe("https://a.example/s");
  });

  it("tries the base path candidates, then the origin root", async () => {
    const r = recorder((u) => (u === "https://a.example/openapi.json" ? fakeRes(SPEC) : fakeRes("nope", 404)));
    const t = makeDeps(r.fetch);
    await makeHandler(() => t.deps)(input("rest", "https://a.example/api/v1", null));
    expect(r.urls).toEqual([...SIX.map((p) => `https://a.example/api/v1${p}`), "https://a.example/openapi.json"]);
  });

  it("origin-only base URL requests each root URL once before failing", async () => {
    const r = recorder(() => fakeRes("nope", 404));
    const t = makeDeps(r.fetch);
    await expect(makeHandler(() => t.deps)(input("rest", "https://a.example", null))).resolves.toMatchObject({ endpointCount: 0 });
    expect(r.urls.slice(0, 6)).toEqual(SIX.map((p) => `https://a.example${p}`));
    expect(t.puts).toHaveLength(1);
    expect(t.doc()).toMatchObject({ endpoints: [], specUrl: null, title: null, truncated: false });
  });

  it("skips an HTML 200 response and uses the next candidate", async () => {
    const r = recorder((u) =>
      u.endsWith("/openapi.json") ? fakeRes("<!doctype html><html></html>") : u.endsWith("/swagger.json") ? fakeRes(SPEC) : fakeRes("nope", 404),
    );
    const t = makeDeps(r.fetch);
    const out = await makeHandler(() => t.deps)(input("rest", "https://a.example", null));
    expect(out.endpointCount).toBe(1);
    expect(r.urls).toEqual(["https://a.example/openapi.json", "https://a.example/swagger.json"]);
  });

  it("stops at the first thrown probe and writes nothing", async () => {
    const urls: string[] = [];
    const t = makeDeps(async (u) => {
      urls.push(u);
      throw new Error("connect ECONNREFUSED");
    });
    await expect(makeHandler(() => t.deps)(input("rest", "https://a.example", null))).rejects.toMatchObject({
      name: "DiscoveryFailed",
      message: expect.stringMatching(/^Couldn't reach https:\/\/a\.example/),
    });
    expect(urls).toHaveLength(1);
    expect(t.puts).toHaveLength(0);
  });
});

describe("MCP protocol details (fake server)", () => {
  it("sends session + protocol headers, paginates, truncates, deletes the session", async () => {
    const calls: Array<{ method?: string; headers?: Record<string, string>; rpc?: any }> = [];
    const big = { type: "object", properties: { x: { type: "string", description: "y".repeat(5000) } } };
    const fetch: DiscoveryDeps["fetch"] = async (_u, o): Promise<SafeFetchResponse> => {
      const rpc = o!.body ? JSON.parse(o!.body) : undefined;
      calls.push({ method: o!.method, headers: o!.headers, rpc });
      if (o!.method === "DELETE") return fakeRes("", 200);
      if (rpc.method === "initialize") {
        return { ...fakeRes(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26", serverInfo: { name: "S" } } })), headers: { "mcp-session-id": "sess1", "content-type": "application/json" } };
      }
      if (rpc.method === "notifications/initialized") return fakeRes("", 202);
      const page2 = rpc.params?.cursor === "c1";
      const result = page2
        ? { tools: [{ name: "b", description: "d".repeat(900), inputSchema: big }] }
        : { tools: [{ name: "a" }], nextCursor: "c1" };
      return { ...fakeRes(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result })}\n\n`), headers: { "content-type": "text/event-stream" } };
    };
    const t = makeDeps(fetch);
    await makeHandler(() => t.deps)(input("mcp", "https://m.example/mcp", null));
    const doc = t.doc();
    expect(doc.tools!.map((x) => x.name)).toEqual(["a", "b"]);
    expect(doc.tools![1]!.description!.length).toBe(500);
    expect(doc.tools![1]!.inputSchema).toEqual({ type: "object" });
    expect(doc.truncated).toBe(true);
    expect(doc.title).toBe("S");
    const list = calls.filter((c) => c.rpc?.method === "tools/list");
    expect(list).toHaveLength(2);
    expect(list[0]!.headers).toMatchObject({ "Mcp-Session-Id": "sess1", "MCP-Protocol-Version": "2025-03-26" });
    expect(calls.at(-1)!.method).toBe("DELETE");
    expect(calls[0]!.rpc.params.protocolVersion).toBe("2025-06-18");
  });
});

describe("OpenAPI normalization", () => {
  it("Swagger 2.0", () => {
    const n = normalizeOpenApi({
      swagger: "2.0",
      info: { title: "Old" },
      consumes: ["application/json"],
      paths: {
        "/pets/{id}": {
          parameters: [{ name: "id", in: "path", required: true, type: "integer" }],
          get: { summary: "Get pet", parameters: [{ name: "X-Trace", in: "header", type: "string" }, { name: "verbose", in: "query", type: "boolean", default: false }] },
          options: { summary: "ignored" },
          head: {},
        },
        "/pets": {
          post: { parameters: [{ name: "body", in: "body", schema: { $ref: "#/definitions/Pet" } }] },
        },
      },
      definitions: { Pet: { type: "object", properties: { name: { type: "string" }, age: { type: "integer", minimum: 0 } } } },
    })!;
    expect(n.title).toBe("Old");
    expect(n.endpoints).toHaveLength(2);
    const get = n.endpoints.find((e) => e.method === "GET")!;
    expect(get.parameters.map((p) => [p.name, p.in, p.type])).toEqual([["id", "path", "integer"], ["X-Trace", "header", "string"], ["verbose", "query", "boolean"]]);
    expect(get.parameters[2]!.example).toBe(false);
    const post = n.endpoints.find((e) => e.method === "POST")!;
    expect(post.requestBody).toEqual({ contentType: "application/json", json: true, example: { name: "string", age: 0 } });
  });

  it("YAML 3.0 with $refs", () => {
    const yaml = `
openapi: 3.0.3
info: { title: Y }
paths:
  /orders:
    post:
      summary: Create order
      requestBody:
        $ref: '#/components/requestBodies/NewOrder'
    get:
      parameters:
        - $ref: '#/components/parameters/Limit'
components:
  parameters:
    Limit: { name: limit, in: query, schema: { type: integer, default: 10 } }
  requestBodies:
    NewOrder:
      content:
        application/json:
          schema: { $ref: '#/components/schemas/Order' }
  schemas:
    Order:
      type: object
      properties:
        sku: { type: string, example: ABC }
        lines: { type: array, items: { $ref: '#/components/schemas/Line' } }
    Line:
      allOf:
        - { type: object, properties: { qty: { type: integer, enum: [3, 4] } } }
`;
    const n = normalizeOpenApi(parseSpecText(yaml))!;
    const post = n.endpoints.find((e) => e.method === "POST")!;
    expect(post.requestBody!.example).toEqual({ sku: "ABC", lines: [{ qty: 3 }] });
    expect(n.endpoints.find((e) => e.method === "GET")!.parameters[0]).toMatchObject({ name: "limit", example: 10, required: false });
  });

  it("survives cyclic refs", () => {
    const n = normalizeOpenApi({
      openapi: "3.0.0",
      paths: { "/a": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/N" } } } } } } },
      components: { schemas: { N: { type: "object", properties: { next: { $ref: "#/components/schemas/N" } } }, Loop: { $ref: "#/components/schemas/Loop" } } },
    })!;
    expect(n.endpoints[0]!.requestBody).not.toBeNull();
  });

  it("limits endpoints and summary length", () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 120; i++) paths[`/p${i}`] = { get: { summary: "s".repeat(500) }, delete: {}, trace: {} };
    const n = normalizeOpenApi({ openapi: "3.0.0", paths })!;
    expect(n.endpoints).toHaveLength(200);
    expect(n.truncated).toBe(true);
    expect(n.endpoints[0]!.summary!.length).toBe(200);
  });
});

const oas = (extra: Record<string, unknown>, op: Record<string, unknown> = {}) => ({ openapi: "3.0.0", paths: { "/a": { get: op } }, ...extra });
const authOf = (spec: unknown) => normalizeOpenApi(spec)!.endpoints[0]!.auth;

describe("serverPath", () => {
  const sp = (extra: Record<string, unknown>) => normalizeOpenApi(oas(extra))!.serverPath;
  it("extracts and normalizes", () => {
    expect(sp({ servers: [{ url: "/api/v3" }] })).toBe("/api/v3");
    expect(sp({ servers: [{ url: "https://x.example/v1/" }] })).toBe("/v1");
    expect(sp({ servers: [{ url: "https://{host}/{base}", variables: { host: { default: "h.example" }, base: { default: "v2" } } }] })).toBe("/v2");
    expect(sp({ servers: [{ url: "/{base}", variables: {} }] })).toBe("");
    expect(sp({ servers: [{ url: "v1" }] })).toBe("/v1");
    expect(sp({ servers: [{ url: "./v1" }] })).toBe("/v1");
    expect(sp({ servers: [{ url: "/" }] })).toBe("");
    expect(sp({})).toBe("");
    expect(sp({ swagger: "2.0", basePath: "/api/" })).toBe("/api");
  });
});

describe("alignEndpointPaths", () => {
  const eps = (...paths: string[]): DocEndpoint[] => paths.map((path) => ({ method: "GET", path, summary: null, parameters: [], requestBody: null, auth: null }));
  const run = (paths: string[], P: string, base: string) => {
    const r = alignEndpointPaths(eps(...paths), P, base);
    return { paths: r.endpoints.map((e) => e.path), note: r.note };
  };
  it("Petstore: adds the server path", () => {
    const r = run(["/pet", "/"], "/api/v3", "https://x.example");
    expect(r.paths).toEqual(["/api/v3/pet", "/api/v3"]);
    expect(r.note).toBe("Added /api/v3 from the spec's servers to every path.");
  });
  it("unchanged when base already has it", () => {
    expect(run(["/pet"], "/api/v3", "https://x.example/api/v3/")).toEqual({ paths: ["/pet"], note: null });
  });
  it("adds only the missing part", () => {
    expect(run(["/pet"], "/api/v3", "https://x.example/api").paths).toEqual(["/v3/pet"]);
  });
  it("mismatch leaves paths and notes it", () => {
    const r = run(["/pet"], "/api/v3", "https://x.example/other");
    expect(r.paths).toEqual(["/pet"]);
    expect(r.note).toBe("The spec's server path /api/v3 doesn't match the target's base path /other; paths were left as the spec lists them.");
  });
  it("strips a doubled base path", () => {
    const r = run(["/api/v1/items", "/api/v1"], "", "https://x.example/api/v1");
    expect(r.paths).toEqual(["/items", "/"]);
    expect(r.note).toBe("Removed /api/v1 (already in the target's base URL) from every path.");
  });
  it("does not strip when only some paths have the base", () => {
    expect(run(["/api/v1/items", "/other"], "", "https://x.example/api/v1").paths).toEqual(["/api/v1/items", "/other"]);
  });
});

describe("serverPath end to end", () => {
  it("writes prefixed endpoints and a pathNote", async () => {
    const spec = JSON.stringify({ openapi: "3.0.0", servers: [{ url: "/api/v3" }], paths: { "/pet": { get: {} } } });
    const t = makeDeps(async () => fakeRes(spec));
    await makeHandler(() => t.deps)(input("rest", "https://a.example", "https://a.example/spec.json"));
    expect(t.doc().endpoints![0]!.path).toBe("/api/v3/pet");
    expect(t.doc().pathNote).toBe("Added /api/v3 from the spec's servers to every path.");
  });
});

describe("auth requirements", () => {
  const schemes = {
    k: { type: "apiKey", in: "header", name: "X-API-Key" },
    q: { type: "apiKey", in: "query", name: "api_key" },
    c: { type: "apiKey", in: "cookie", name: "sid" },
    b: { type: "http", scheme: "Bearer" },
    ba: { type: "http", scheme: "basic" },
    d: { type: "http", scheme: "Digest" },
    o: { type: "oauth2", flows: {} },
  };
  const withSec = (security: unknown, op: Record<string, unknown> = {}) => oas({ security, components: { securitySchemes: schemes } }, op);
  it("describes each scheme type", () => {
    expect(authOf(withSec([{ k: [] }]))).toEqual(['API key in header "X-API-Key"']);
    expect(authOf(withSec([{ q: [] }]))).toEqual(['API key in query parameter "api_key"']);
    expect(authOf(withSec([{ c: [] }]))).toEqual(['API key in cookie "sid"']);
    expect(authOf(withSec([{ b: [] }]))).toEqual(["Authorization: Bearer <token>"]);
    expect(authOf(withSec([{ ba: [] }]))).toEqual(["Authorization: Basic <base64 user:password>"]);
    expect(authOf(withSec([{ d: [] }]))).toEqual(["Authorization: Digest <credentials>"]);
    expect(authOf(withSec([{ o: ["r"] }]))).toEqual(["OAuth2 access token (Authorization: Bearer <token>)"]);
    expect(authOf(withSec([{ nope: [] }]))).toEqual(['"nope" credentials (scheme not described in the spec)']);
  });
  it("Swagger 2 basic and apiKey", () => {
    const base = { swagger: "2.0", paths: { "/a": { get: {} } }, securityDefinitions: { bs: { type: "basic" }, ak: { type: "apiKey", in: "query", name: "t" } } };
    expect(authOf({ ...base, security: [{ bs: [] }] })).toEqual(["Authorization: Basic <base64 user:password>"]);
    expect(authOf({ ...base, security: [{ ak: [] }] })).toEqual(['API key in query parameter "t"']);
  });
  it("operation security overrides root; [] and {} mean none", () => {
    expect(authOf(withSec([{ k: [] }], { security: [] }))).toBeNull();
    expect(authOf(withSec([{ k: [] }], { security: [{ b: [] }] }))).toEqual(["Authorization: Bearer <token>"]);
    expect(authOf(withSec([{ k: [] }, {}]))).toBeNull();
    expect(authOf(oas({}))).toBeNull();
  });
  it("ANDs within a requirement and ORs across items; caps at 5", () => {
    expect(authOf(withSec([{ k: [], b: [] }, { o: [] }]))).toEqual(['API key in header "X-API-Key" + Authorization: Bearer <token>', "OAuth2 access token (Authorization: Bearer <token>)"]);
    expect(authOf(withSec(Array.from({ length: 8 }, () => ({ k: [] }))))).toHaveLength(5);
  });
  it("keeps header params except Accept/Content-Type/Authorization", () => {
    const n = normalizeOpenApi(
      oas({}, { parameters: ["Accept", "content-type", "Authorization", "X-Tenant"].map((name) => ({ name, in: "header", required: name === "X-Tenant", schema: { type: "string" } })) }),
    )!;
    expect(n.endpoints[0]!.parameters).toMatchObject([{ name: "X-Tenant", in: "header", required: true }]);
  });
});

describe("example bodies", () => {
  const body = (schema: unknown, extra: Record<string, unknown> = {}) =>
    normalizeOpenApi({ openapi: "3.0.0", ...extra, paths: { "/a": { post: { requestBody: { content: { "application/json": { schema } } } } } } })!.endpoints[0]!.requestBody!;
  it("skips readOnly properties (also via $ref)", () => {
    const b = body({ type: "object", properties: { id: { type: "integer", readOnly: true }, r: { $ref: "#/components/schemas/R" }, n: { type: "string" } } }, { components: { schemas: { R: { type: "string", readOnly: true } } } });
    expect(b.example).toEqual({ n: "string" });
  });
  it("uses string formats", () => {
    const f = (format: string) => body({ type: "string", format }).example;
    expect(f("email")).toBe("user@example.com");
    expect(f("uuid")).toBe("3fa85f64-5717-4562-b3fc-2c963f66afa6");
    for (const u of ["uri", "url", "uri-reference"]) expect(f(u)).toBe("https://example.com");
    expect(f("hostname")).toBe("example.com");
    expect(f("ipv4")).toBe("192.0.2.1");
    expect(f("ipv6")).toBe("2001:db8::1");
    expect(f("time")).toBe("12:00:00");
    expect(f("password")).toBe("Example-passw0rd");
    expect(f("byte")).toBe("ZXhhbXBsZQ==");
    expect(f("date-time")).toBe("2024-01-01T00:00:00Z");
    expect(f("date")).toBe("2024-01-01");
  });
  it("honors minLength and maxLength", () => {
    expect(body({ type: "string", minLength: 10 }).example).toBe("stringxxxx");
    expect(body({ type: "string", maxLength: 3 }).example).toBe("str");
  });
  it("Swagger 2 consumes prefers json, then first, then default", () => {
    const sw = (consumes?: unknown[]) =>
      normalizeOpenApi({ swagger: "2.0", ...(consumes ? { consumes } : {}), paths: { "/a": { post: { parameters: [{ name: "b", in: "body", schema: { type: "object" } }] } } } })!.endpoints[0]!.requestBody!;
    expect(sw(["application/xml", "application/json"])).toMatchObject({ contentType: "application/json", json: true });
    expect(sw(["application/xml", "text/plain"])).toMatchObject({ contentType: "application/xml", json: false });
    expect(sw().contentType).toBe("application/json");
  });
  it("flags non-JSON bodies", () => {
    const n = normalizeOpenApi({ openapi: "3.0.0", paths: { "/a": { post: { requestBody: { content: { "multipart/form-data": { schema: { type: "object" } } } } } } } })!;
    expect(n.endpoints[0]!.requestBody).toMatchObject({ contentType: "multipart/form-data", json: false });
  });
});

describe("web-search fallback", () => {
  const usable = JSON.stringify({ specUrl: null, endpoints: [{ method: "GET", path: "/things", summary: "List", auth: null, requestBodyExample: null }] });
  const prov = (generateGrounded: LlmProvider["generateGrounded"]) => {
    const spy = vi.fn(generateGrounded);
    const provider: LlmProvider = { generateJson: async () => ({}), generateText: async () => "", generateGrounded: spy };
    return { provider, spy };
  };
  const notFound = async (url: string) => fakeRes("", url.includes("/things") ? 200 : 404);
  const run = async (p: (() => LlmProvider) | undefined, specUrl: string | null = null, fetchImpl: DiscoveryDeps["fetch"] = notFound) => {
    const t = makeDeps(fetchImpl);
    t.deps.provider = p;
    const out = await makeHandler(() => t.deps)(input("rest", "https://api.example.com", specUrl));
    return { out, t };
  };

  afterEach(() => {
    delete process.env.DISCOVERY_SEARCH;
    delete process.env.DISCOVERY_SITE;
    delete process.env.DISCOVERY_APIS_GURU;
  });

  it("stores ai-search endpoints when there is no spec", async () => {
    const { provider } = prov(async () => ({ text: usable, sources: [] }));
    const { out, t } = await run(() => provider);
    expect(out.endpointCount).toBe(1);
    expect(t.doc().endpoints![0]).toMatchObject({ source: "ai-search", verified: true, path: "/things" });
    expect(t.doc().searchNote).toContain("Gemini web search");
  });

  it("keeps the empty no-spec doc when the provider fails or is missing", async () => {
    const failing = prov(async () => {
      throw new LlmError("quota");
    });
    for (const p of [() => failing.provider, () => { throw new LlmNotConfigured(); }, undefined]) {
      const { out, t } = await run(p);
      expect(out.endpointCount).toBe(0);
      expect(t.doc()).toMatchObject({ endpoints: [], specUrl: null });
      expect(t.doc().searchNote).toContain("site:");
      expect(t.doc().discoverySource).toBe("none");
    }
  });

  it("DISCOVERY_SEARCH=off never calls the provider", async () => {
    process.env.DISCOVERY_SEARCH = "off";
    const { provider, spy } = prov(async () => ({ text: usable, sources: [] }));
    const { out } = await run(() => provider);
    expect(out.endpointCount).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("an explicit spec URL failure never searches", async () => {
    const { provider, spy } = prov(async () => ({ text: usable, sources: [] }));
    await expect(run(() => provider, "https://api.example.com/spec.json")).rejects.toMatchObject({ name: "DiscoveryFailed" });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("fallback chain: site -> APIs.guru -> grounded search", () => {
  const SPEC = JSON.stringify({ openapi: "3.0.0", info: { title: "S" }, paths: { "/things": { get: { summary: "list" } } } });
  const HOME = '<html><body><link rel="service-desc" href="/spec.json"></body></html>';
  const hdr = { "content-type": "text/html" };
  const usable = JSON.stringify({ specUrl: null, endpoints: [{ method: "GET", path: "/things", summary: "List", auth: null, requestBodyExample: null }] });
  // x-origin names the target host: APIs.guru matches need that evidence (or the exact provider:host key).
  const guruListing = JSON.stringify({ apis: { "example.com": { swaggerUrl: "https://api.apis.guru/spec/example.json", info: { "x-origin": [{ url: "https://api.example.com/openapi.json" }] } } } });

  // A configurable fake internet. `site` makes the homepage advertise a spec; `guru` lists the target in APIs.guru.
  const setup = (o: { site?: boolean; guru?: boolean }) => {
    const urls: string[] = [];
    const fetch: DiscoveryDeps["fetch"] = async (url) => {
      urls.push(url);
      if (url === "https://api.example.com" && o.site) return { ...fakeRes(HOME), headers: hdr, url };
      if (url === "https://api.example.com/spec.json" && o.site) return fakeRes(SPEC);
      if (url === "https://api.apis.guru/v2/providers.json" && o.guru) return fakeRes(JSON.stringify({ data: ["example.com"] }));
      if (url === "https://api.apis.guru/v2/example.com.json" && o.guru) return fakeRes(guruListing);
      if (url === "https://api.apis.guru/spec/example.json" && o.guru) return fakeRes(SPEC);
      return fakeRes("", url.endsWith("/things") ? 200 : 404);
    };
    const spy = vi.fn(async () => ({ text: usable, sources: [] }));
    const provider: LlmProvider = { generateJson: async () => ({}), generateText: async () => "", generateGrounded: spy };
    const t = makeDeps(fetch);
    t.deps.provider = () => provider;
    const run = (specUrl: string | null = null) => makeHandler(() => t.deps)(input("rest", "https://api.example.com", specUrl));
    return { t, urls, spy, run };
  };
  const guruFetched = (urls: string[]) => urls.some((u) => u.includes("apis.guru"));

  afterEach(() => {
    delete process.env.DISCOVERY_SEARCH;
    delete process.env.DISCOVERY_SITE;
    delete process.env.DISCOVERY_APIS_GURU;
  });

  it("site finds a spec: APIs.guru and search are never touched", async () => {
    const s = setup({ site: true, guru: true });
    expect((await s.run()).endpointCount).toBe(1);
    expect(s.t.doc()).toMatchObject({ discoverySource: "site-link", specUrl: "https://api.example.com/spec.json" });
    expect(guruFetched(s.urls)).toBe(false);
    expect(s.spy).not.toHaveBeenCalled();
  });

  it("site fails: APIs.guru is used and search is skipped", async () => {
    const s = setup({ guru: true });
    expect((await s.run()).endpointCount).toBe(1);
    expect(s.t.doc()).toMatchObject({ discoverySource: "apis-guru", specUrl: "https://api.apis.guru/spec/example.json" });
    expect(s.spy).not.toHaveBeenCalled();
  });

  it("site and APIs.guru fail: grounded search is tried", async () => {
    const s = setup({});
    expect((await s.run()).endpointCount).toBe(1);
    expect(s.t.doc().discoverySource).toBe("ai-search");
    expect(s.spy).toHaveBeenCalledTimes(1);
  });

  it("everything fails: empty doc with the joined notes", async () => {
    const s = setup({});
    s.spy.mockResolvedValue({ text: "nothing", sources: [] });
    expect((await s.run()).endpointCount).toBe(0);
    const doc = s.t.doc();
    expect(doc).toMatchObject({ endpoints: [], specUrl: null, discoverySource: "none" });
    expect(doc.searchNote).toMatch(/^site: .* apis-guru: .* search: /);
  });

  it("env switches turn each step off", async () => {
    process.env.DISCOVERY_SITE = "off";
    process.env.DISCOVERY_APIS_GURU = "off";
    process.env.DISCOVERY_SEARCH = "off";
    const s = setup({ site: true, guru: true });
    expect((await s.run()).endpointCount).toBe(0);
    expect(s.urls.filter((u) => !/\/(openapi\.json|swagger\.json|v3\/api-docs|openapi\.yaml|swagger\/v1\/swagger\.json|api-docs)$/.test(u))).toEqual([]);
    expect(s.spy).not.toHaveBeenCalled();
    expect(s.t.doc().searchNote).toBeUndefined();

    process.env.DISCOVERY_SITE = "off";
    delete process.env.DISCOVERY_APIS_GURU;
    const g = setup({ site: true, guru: true });
    await g.run();
    expect(g.t.doc().discoverySource).toBe("apis-guru");
  });

  it("an explicit spec URL never triggers fallbacks", async () => {
    const s = setup({ site: true, guru: true });
    await expect(s.run("https://api.example.com/missing.json")).rejects.toMatchObject({ name: "DiscoveryFailed" });
    expect(guruFetched(s.urls)).toBe(false);
    expect(s.spy).not.toHaveBeenCalled();
  });
});
