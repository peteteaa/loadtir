import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { s3Keys, type DiscoveryResult, type PlanningInput } from "@lt/shared/contracts";
import { safeFetch, type SafeFetchOptions, type SafeFetchResponse } from "../lib/safe-fetch";
import type { DiscoveryDoc } from "./discovery-doc";
import { LlmNotConfigured, providerFromEnv, type LlmProvider } from "@lt/shared/llm";
import { searchDiscover } from "./search-discovery";
import { siteDiscover } from "./site-discovery";
import { apisGuruDiscover } from "./apisguru";
import { DISCOVERY_BUDGET_MS, MIN_LLM_MS } from "./ai-endpoints";
import { discoveryFailed } from "./errors";
import { discoverMcp } from "./mcp";
import { normalizeOpenApi, parseSpecText } from "./openapi";
import { alignEndpointPaths } from "./paths";

export type { DiscoveryDoc } from "./discovery-doc";
export { alignEndpointPaths } from "./paths";

export interface DiscoveryDeps {
  s3: { send(cmd: PutObjectCommand): Promise<unknown> };
  bucket: string;
  fetch: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  now: () => Date;
  /** Gemini provider for the web-search fallback when a REST target has no spec; may throw LlmNotConfigured. */
  provider?: () => LlmProvider;
}

export const SPEC_PATHS = ["/openapi.json", "/swagger.json", "/v3/api-docs", "/openapi.yaml", "/swagger/v1/swagger.json", "/api-docs"] as const;

const SPEC_ACCEPT = "application/json, application/yaml, text/yaml, */*";

function toDoc(norm: NonNullable<ReturnType<typeof normalizeOpenApi>>, specUrl: string, baseUrl: string, deps: Pick<DiscoveryDeps, "now">, discoverySource: "spec-url" | "spec-probe"): DiscoveryDoc {
  const aligned = alignEndpointPaths(norm.endpoints, norm.serverPath, baseUrl);
  if (aligned.note) console.log("discovery:", aligned.note);
  return { version: 1, kind: "rest", title: norm.title, fetchedAt: deps.now().toISOString(), truncated: norm.truncated, endpoints: aligned.endpoints, specUrl, pathNote: aligned.note, discoverySource };
}

export async function fetchSpecUrl(specUrl: string, baseUrl: string, deps: Pick<DiscoveryDeps, "fetch" | "now">): Promise<DiscoveryDoc> {
  let res: SafeFetchResponse;
  try {
    res = await deps.fetch(specUrl, { headers: { Accept: SPEC_ACCEPT } });
  } catch (e) {
    console.error("spec fetch failed", e);
    throw discoveryFailed(`Couldn't fetch the OpenAPI spec (${e instanceof Error ? e.message.slice(0, 100) : "request failed"})`);
  }
  if (res.status < 200 || res.status >= 300) throw discoveryFailed(`Couldn't fetch the OpenAPI spec (HTTP ${res.status})`);
  let spec: unknown;
  try {
    spec = parseSpecText(res.body);
  } catch (e) {
    console.error("spec parse failed", e);
    throw discoveryFailed("The OpenAPI spec isn't valid JSON or YAML");
  }
  const norm = normalizeOpenApi(spec);
  if (!norm) throw discoveryFailed("The document isn't an OpenAPI or Swagger spec");
  if (norm.endpoints.length === 0) throw discoveryFailed("The spec has no usable endpoints");
  return toDoc(norm, specUrl, baseUrl, deps, "spec-url");
}

async function probeSpec(baseUrl: string, deps: Pick<DiscoveryDeps, "fetch" | "now">): Promise<DiscoveryDoc> {
  const prefixes = [baseUrl];
  const origin = new URL(baseUrl).origin;
  if (origin !== baseUrl) prefixes.push(origin);
  for (const prefix of prefixes) {
    for (const path of SPEC_PATHS) {
      const url = `${prefix}${path}`;
      let res: SafeFetchResponse;
      try {
        res = await deps.fetch(url, { headers: { Accept: SPEC_ACCEPT }, timeoutMs: 5000 });
      } catch (e) {
        console.error("spec probe failed", url, e);
        throw discoveryFailed(`Couldn't reach ${baseUrl} to look for its OpenAPI spec (${e instanceof Error ? e.message.slice(0, 100) : "request failed"})`);
      }
      if (res.status < 200 || res.status >= 300) continue;
      let norm: ReturnType<typeof normalizeOpenApi>;
      try {
        norm = normalizeOpenApi(parseSpecText(res.body));
      } catch {
        continue;
      }
      if (!norm || norm.endpoints.length === 0) continue;
      console.log("discovery: found OpenAPI spec at", url);
      return toDoc(norm, url, baseUrl, deps, "spec-probe");
    }
  }
  console.log("discovery: no OpenAPI spec found for", baseUrl);
  return { version: 1, kind: "rest", title: null, fetchedAt: deps.now().toISOString(), truncated: false, endpoints: [], specUrl: null, discoverySource: "none" };
}

export async function buildRestDoc(specUrl: string | null, baseUrl: string, deps: Pick<DiscoveryDeps, "fetch" | "now">): Promise<DiscoveryDoc> {
  return specUrl ? fetchSpecUrl(specUrl, baseUrl, deps) : probeSpec(baseUrl, deps);
}

/** Web-search fallback for a no-spec REST target. Never throws; returns `doc` unchanged when it finds nothing. */
export async function searchFallback(
  baseUrl: string,
  doc: DiscoveryDoc,
  d: Pick<DiscoveryDeps, "fetch" | "now" | "provider">,
  deadline?: number,
): Promise<DiscoveryDoc> {
  try {
    const provider = d.provider!();
    const r = await searchDiscover(baseUrl, { provider, fetch: d.fetch, now: d.now, deadline });
    console.log(`discovery search: ${r.note}`);
    return r.doc ?? doc;
  } catch (e) {
    if (e instanceof LlmNotConfigured) console.log("discovery search: skipped (no AI key configured)");
    else console.error("discovery search failed", e);
    return doc;
  }
}

const hasEndpoints = (doc: DiscoveryDoc | null | undefined): doc is DiscoveryDoc => !!doc && (doc.endpoints ?? []).length > 0;

/**
 * Free sources first (the target's own site, APIs.guru), then the quota-gated grounded search. Stops at the first
 * doc with endpoints. Returns `doc` (the empty no-spec doc) with searchNote = every step's note when all fail.
 * Switch steps off with DISCOVERY_SITE / DISCOVERY_APIS_GURU / DISCOVERY_SEARCH = "off".
 */
export async function fallbackDiscovery(baseUrl: string, doc: DiscoveryDoc, d: Pick<DiscoveryDeps, "fetch" | "now" | "provider">, deadline: number): Promise<DiscoveryDoc> {
  const notes: string[] = [];
  const log = (step: string, note: string) => {
    console.log(`discovery ${step}: ${note}`);
    notes.push(`${step}: ${note}`);
  };
  const timeLeft = () => deadline - Date.now() > 0;

  if (process.env.DISCOVERY_SITE !== "off" && timeLeft()) {
    try {
      const r = await siteDiscover(baseUrl, { fetch: d.fetch, now: d.now, provider: d.provider, deadline });
      log("site", r.note);
      if (hasEndpoints(r.doc)) return r.doc;
    } catch (e) {
      console.error("discovery site failed", e);
    }
  }
  if (process.env.DISCOVERY_APIS_GURU !== "off" && timeLeft()) {
    try {
      const r = await apisGuruDiscover(baseUrl, { fetch: d.fetch, now: d.now });
      log("apis-guru", r.note);
      if (hasEndpoints(r.doc)) return r.doc;
    } catch (e) {
      console.error("discovery apis-guru failed", e);
    }
  }
  if (d.provider && process.env.DISCOVERY_SEARCH !== "off" && deadline - Date.now() >= MIN_LLM_MS) {
    try {
      const provider = d.provider();
      const r = await searchDiscover(baseUrl, { provider, fetch: d.fetch, now: d.now, deadline });
      log("search", r.note);
      if (hasEndpoints(r.doc)) return r.doc;
    } catch (e) {
      if (e instanceof LlmNotConfigured) log("search", "skipped (no AI key configured)");
      else console.error("discovery search failed", e);
    }
  }
  return notes.length ? { ...doc, searchNote: notes.join(" ") } : doc;
}

export function makeHandler(deps: () => DiscoveryDeps) {
  return async (input: PlanningInput): Promise<DiscoveryResult> => {
    const d = deps();
    const deadline = Date.now() + DISCOVERY_BUDGET_MS;
    let doc: DiscoveryDoc;
    try {
      if (input.target.kind === "rest") {
        doc = await buildRestDoc(input.target.specUrl, input.target.baseUrl, d);
      } else {
        const m = await discoverMcp(input.target.baseUrl, d.fetch);
        doc = { version: 1, kind: "mcp", title: m.title, fetchedAt: d.now().toISOString(), truncated: m.truncated, tools: m.tools };
      }
    } catch (e) {
      if (e instanceof Error && e.name === "DiscoveryFailed") throw e;
      console.error("discovery failed", e);
      throw discoveryFailed("Discovery failed unexpectedly");
    }
    if (doc.kind === "rest" && doc.specUrl === null && doc.endpoints!.length === 0) {
      doc = await fallbackDiscovery(input.target.baseUrl, doc, d, deadline);
    }
    const endpointCount = doc.kind === "rest" ? doc.endpoints!.length : doc.tools!.length;
    const noSpec = doc.kind === "rest" && doc.specUrl === null && endpointCount === 0;
    if (endpointCount === 0 && !noSpec) throw discoveryFailed(doc.kind === "rest" ? "The spec has no usable endpoints" : "The MCP server lists no tools");
    const key = s3Keys.discovery(input.testId);
    await d.s3.send(new PutObjectCommand({ Bucket: d.bucket, Key: key, Body: JSON.stringify(doc), ContentType: "application/json" }));
    return { discoveryKey: key, endpointCount };
  };
}

let cached: DiscoveryDeps | undefined;
export const defaultDeps = (): DiscoveryDeps => {
  if (cached) return cached;
  const bucket = process.env.DATA_BUCKET;
  if (!bucket) throw new Error("DATA_BUCKET is not set");
  cached = { s3: new S3Client({}), bucket, fetch: (url, opts) => safeFetch(url, opts), now: () => new Date(), provider: () => providerFromEnv() };
  return cached;
};

export const handler = makeHandler(defaultDeps);
