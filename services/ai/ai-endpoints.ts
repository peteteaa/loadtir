/** Shared parsing, validation and GET verification for endpoint lists an AI read from web pages. */
import type { DiscoveryDoc, DocEndpoint, DocMethod } from "./discovery-doc";
import type { DiscoveryDeps } from "./discovery";

export type AiSource = "ai-search" | "ai-docs";
export const MAX_ENDPOINTS = 40;
const MAX_VERIFY = 15;
export const DEFAULT_VERIFY_BUDGET_MS = 30_000;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const PATH_RE = /^\/(?!\/)[^\s\\?#]*$/;

export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1]! : text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  return JSON.parse(candidate);
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseEndpoints(raw: unknown, source: AiSource): DocEndpoint[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DocEndpoint[] = [];
  for (const r of raw) {
    if (!isObj(r)) continue;
    const method = typeof r.method === "string" ? r.method.trim().toUpperCase() : "";
    if (!METHODS.has(method)) continue;
    if (typeof r.path !== "string") continue;
    const path = r.path.trim().split("?")[0]!;
    if (path.length > 512 || !PATH_RE.test(path)) continue;
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const summary = typeof r.summary === "string" && r.summary.trim() ? r.summary.trim().slice(0, 200) : null;
    const auth = typeof r.auth === "string" && r.auth.trim() ? r.auth.trim().slice(0, 160) : null;
    let example: unknown = null;
    if (r.requestBodyExample !== undefined && r.requestBodyExample !== null) {
      try {
        if (JSON.stringify(r.requestBodyExample).length <= 4096) example = r.requestBodyExample;
      } catch {
        /* drop */
      }
    }
    const parameters = [...path.matchAll(/\{([^{}/]+)\}/g)].map((m) => ({ name: m[1]!, in: "path" as const, required: true, type: null, example: null }));
    out.push({
      method: method as DocMethod,
      path,
      summary,
      parameters,
      requestBody: example !== null ? { contentType: "application/json", example, json: true } : null,
      auth: auth ? [auth] : null,
      source,
      verified: null,
    });
    if (out.length >= MAX_ENDPOINTS) break;
  }
  return out;
}

export function httpUrl(s: unknown): string | null {
  if (typeof s !== "string") return null;
  try {
    const u = new URL(s.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** URL to probe for a GET endpoint, or null when it would leave the target's origin or base path. */
function verifyUrl(baseUrl: string, path: string): string | null {
  try {
    const base = new URL(baseUrl);
    const basePath = base.pathname.replace(/\/+$/, "");
    const u = new URL(base.origin + basePath + path.replace(/\{[^{}/]*\}/g, "1"));
    if (u.origin !== base.origin) return null;
    if (basePath && u.pathname !== basePath && !u.pathname.startsWith(basePath + "/")) return null;
    return u.href;
  } catch {
    return null;
  }
}


export interface VerifyResult {
  kept: DocEndpoint[];
  removed: number;
  verifiedCount: number;
}

/** Check GET endpoints with one read-only request each (404/405/410 removes them). Mutates endpoints. */
export async function verifyEndpoints(
  endpoints: DocEndpoint[],
  baseUrl: string,
  fetch: DiscoveryDeps["fetch"],
  budgetMs: number = DEFAULT_VERIFY_BUDGET_MS,
): Promise<VerifyResult> {
  const kept: DocEndpoint[] = [];
  const started = Date.now();
  let stopped = false;
  let checked = 0;
  let verifiedCount = 0;
  let removed = 0;
  for (const ep of endpoints) {
    if (ep.method !== "GET") {
      kept.push(ep);
      continue;
    }
    if (stopped || checked >= MAX_VERIFY || Date.now() - started > budgetMs) {
      kept.push(ep);
      continue;
    }
    const url = verifyUrl(baseUrl, ep.path);
    if (!url) {
      removed++;
      continue;
    }
    checked++;
    try {
      const res = await fetch(url, { timeoutMs: 5000, maxBytes: 65536 });
      if (res.status === 404 || res.status === 405 || res.status === 410) {
        removed++;
        continue;
      }
      ep.verified = true;
      verifiedCount++;
      if ((res.status === 401 || res.status === 403) && !ep.auth) {
        ep.auth = ["Needs credentials (the API answered 401/403; the scheme is unknown)"];
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes("larger than")) {
        ep.verified = true;
        verifiedCount++;
      } else {
        stopped = true;
      }
    }
    kept.push(ep);
  }
  return { kept, removed, verifiedCount };
}

/** "N unverified writes, M GET not checked" fragment shared by the notes. */
export function unverifiedSummary(kept: DocEndpoint[]): string {
  const writes = kept.filter((e) => e.method !== "GET").length;
  const gets = kept.filter((e) => e.method === "GET" && e.verified !== true).length;
  return `${writes} unverified write${writes === 1 ? "" : "s"}${gets ? `, ${gets} GET not checked` : ""}`;
}

export type { DiscoveryDoc };

/** Discovery fallbacks share this budget (ms) from the start of the handler. */
export const DISCOVERY_BUDGET_MS = 100_000;
/** A Gemini call is only started when at least this many ms remain. */
export const MIN_LLM_MS = 55_000;

export const remainingMs = (deadline: number | undefined): number => (deadline === undefined ? Infinity : deadline - Date.now());

/** Verification budget in ms: min(30 s, remaining - 5 s); null when under 2 s (skip verification). */
export function verifyBudget(deadline: number | undefined): number | null {
  const b = Math.min(DEFAULT_VERIFY_BUDGET_MS, remainingMs(deadline) - 5000);
  return b < 2000 ? null : b;
}

/** Verify with the deadline-derived budget; skips (endpoints stay verified: null) when too little time is left. */
export async function verifyWithDeadline(endpoints: DocEndpoint[], baseUrl: string, fetch: DiscoveryDeps["fetch"], deadline: number | undefined): Promise<VerifyResult> {
  const budget = verifyBudget(deadline);
  if (budget === null) return { kept: endpoints, removed: 0, verifiedCount: 0 };
  return verifyEndpoints(endpoints, baseUrl, fetch, budget);
}
