/**
 * The HTTP API between the SPA and API Gateway. Both sides import these types; the API
 * handlers and the SPA's mock client must both satisfy them.
 *
 * Every route requires a Cognito ID token (Authorization header). Users only see their own rows.
 *
 *   GET    /targets               → ListTargetsResponse
 *   POST   /targets               CreateTargetBody → TargetDto                 201
 *   GET    /targets/{id}          → TargetDto
 *   DELETE /targets/{id}          → (empty)                                    204   409 if a run is active
 *   GET    /tests                 → ListTestsResponse
 *   POST   /tests                 CreateTestBody → TestSummaryDto              202   starts AI planning
 *   GET    /tests/{id}            → TestDetailDto
 *   DELETE /tests/{id}            → (empty)                                    204   409 if a run is active
 *   PUT    /tests/{id}/plan       UpdatePlanBody → TestDetailDto                     409 while planning
 *   POST   /tests/{id}/runs       CreateRunBody → RunSummaryDto                202   409 / 429 on caps; 400 if the plan uses {{token}} and none was given
 *   GET    /runs/{id}             → RunDetailDto
 *   GET    /runs/{id}/results     → RunResultsDto                                    404 until merged
 *
 * Errors: status 400/401/403/404/409/429/500 with body ApiError. Dates are ISO 8601 strings.
 */
import type { Plan, TargetKind } from "./plan";
import type { RunStatus, TestStatus } from "./contracts";
import type { StepStats } from "./histogram";

export interface ApiError {
  error: string;
  /** Field-level messages, e.g. plan validation errors. */
  details?: string[];
}

// ---- Targets ----

export interface TargetDto {
  id: string;
  name: string;
  kind: TargetKind;
  /** REST: the API's base URL, which every plan path is appended to. MCP: the MCP endpoint. */
  baseUrl: string;
  /** REST only: where the OpenAPI document lives. Null: discovery looks for it at the usual paths. */
  specUrl: string | null;
  createdAt: string;
}

export interface CreateTargetBody {
  name: string;
  kind: TargetKind;
  baseUrl: string;
  specUrl?: string | null;
}

export interface ListTargetsResponse {
  targets: TargetDto[];
}

// ---- Tests ----

export interface TestSummaryDto {
  id: string;
  targetId: string;
  targetName: string;
  goal: string;
  status: TestStatus;
  createdAt: string;
  updatedAt: string;
}

export interface TestDetailDto extends TestSummaryDto {
  target: TargetDto;
  plan: Plan | null;
  planSource: "ai" | "user" | null;
  planError: string | null;
  /** Newest first. */
  runs: RunSummaryDto[];
}

export interface CreateTestBody {
  targetId: string;
  goal: string;
  turnstileToken: string;
}

/** `plan` is validated server-side with validatePlan(); a 400 carries the errors in `details`. */
export interface UpdatePlanBody {
  plan: unknown;
}

export interface ListTestsResponse {
  tests: TestSummaryDto[];
}

// ---- Runs ----

/**
 * Optional. `authToken` replaces {{token}} in the plan for this run only; it is never stored in the
 * database or returned by any route, and it is deleted from S3 when the run ends.
 */
export interface CreateRunBody {
  authToken?: string;
}

export interface RunTotals {
  requests: number;
  errors: number;
  errorRate: number;
  rps: number;
}

export interface RunSummaryDto {
  id: string;
  testId: string;
  status: RunStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export interface RunDetailDto extends RunSummaryDto {
  /** The plan as approved; later edits to the test don't change it. */
  plan: Plan;
  totals: RunTotals | null;
  /** Markdown from the AI. Untrusted (it can quote the target's own docs): sanitize before rendering. */
  reportMd: string | null;
  reportError: string | null;
}

export interface StepResultDto extends StepStats {
  stepId: string;
  label: string;
  /** Counts per latency bucket; one more entry than bucketBoundsMs (the last is "> 10000 ms"). */
  buckets: number[];
}

export interface RunResultsDto {
  runId: string;
  status: RunStatus;
  durationSec: number;
  totals: RunTotals;
  steps: StepResultDto[];
  /** Upper bounds in ms of every bucket except the last, overflow one. */
  bucketBoundsMs: number[];
}

// ---- Runtime config for the SPA ----

/**
 * Served as /config.json next to index.html. The Web stack writes it at deploy time from the
 * Auth and Api stacks' outputs, so one SPA build works in any environment. When the file is
 * missing (local dev), the SPA falls back to its VITE_* variables.
 */
export interface WebRuntimeConfig {
  /** API Gateway base URL (or the custom domain), no trailing slash. */
  apiUrl: string;
  /** null → the SPA's mock auth (local dev only). */
  auth: {
    /** Cognito managed login base URL, e.g. https://lt-auth-123.auth.us-east-1.amazoncognito.com */
    domain: string;
    clientId: string;
    /** Whether to offer "Continue with Google" (the Google IdP is configured on the pool). */
    googleEnabled: boolean;
  } | null;
  /** Cloudflare Turnstile site key. */
  turnstileSiteKey: string | null;
}

// ---- Input validation shared by the SPA form and the API ----

export const LIMITS = { targetName: 100, goal: 2000, url: 2048 } as const;

export type Validated<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/**
 * Hosts a target may never use: loopback, private, link-local (cloud metadata), CGNAT,
 * multicast and reserved ranges, plus local-only names. This is a static check on the URL;
 * a hostname that *resolves* to a private address is caught by the resolve check in
 * discovery and render-script.
 */
export function isForbiddenHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || /\.(localhost|local|internal|home\.arpa)$/.test(h)) return true;

  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) return isForbiddenIPv4(v4.slice(1).map(Number));

  if (h.includes(":")) {
    if (h === "::" || h === "::1") return true;
    const mapped = h.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (mapped) return isForbiddenIPv4(mapped.slice(1).map(Number));
    if (/^::ffff:/.test(h)) return true; // hex-form mapped address; no reason to allow it
    const first = parseInt(h.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  // Integer or hex IPv4 forms ("2130706433", "0x7f000001") that browsers and fetch normalize.
  if (/^(0x[0-9a-f]+|\d+)$/.test(h)) return true;
  return false;
}

function isForbiddenIPv4([a, b]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a! >= 224
  );
}

function checkUrl(field: string, raw: unknown, errors: string[]): string | null {
  if (typeof raw !== "string" || raw.trim() === "") {
    errors.push(`${field}: required`);
    return null;
  }
  if (raw.length > LIMITS.url) {
    errors.push(`${field}: longer than ${LIMITS.url} characters`);
    return null;
  }
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    errors.push(`${field}: not a valid URL`);
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") errors.push(`${field}: must be http or https`);
  if (u.username || u.password) errors.push(`${field}: must not contain credentials`);
  if (u.search || u.hash) errors.push(`${field}: must not have a query string or fragment`);
  if (isForbiddenHost(u.hostname)) errors.push(`${field}: private, local and metadata addresses aren't allowed`);
  // Normalized: no trailing slash, so plan paths ("/x") append cleanly.
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

export function validateCreateTarget(body: unknown): Validated<Required<CreateTargetBody>> {
  const b = (body ?? {}) as Record<string, unknown>;
  const errors: string[] = [];
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name) errors.push("name: required");
  else if (name.length > LIMITS.targetName) errors.push(`name: longer than ${LIMITS.targetName} characters`);
  const kind = b.kind;
  if (kind !== "rest" && kind !== "mcp") errors.push('kind: must be "rest" or "mcp"');
  const baseUrl = checkUrl("baseUrl", b.baseUrl, errors);
  let specUrl: string | null = null;
  if (kind === "rest") {
    // Optional: when blank, discovery looks for the spec at the usual paths on the base URL.
    const blank = b.specUrl == null || (typeof b.specUrl === "string" && b.specUrl.trim() === "");
    if (!blank) specUrl = checkUrl("specUrl", b.specUrl, errors);
  } else if (b.specUrl != null && b.specUrl !== "") {
    errors.push("specUrl: only REST targets have an OpenAPI spec");
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { name, kind: kind as TargetKind, baseUrl: baseUrl!, specUrl } };
}

export function validateGoal(goal: unknown): Validated<string> {
  if (typeof goal !== "string" || goal.trim() === "") return { ok: false, errors: ["goal: required"] };
  const g = goal.trim();
  if (g.length > LIMITS.goal) return { ok: false, errors: [`goal: longer than ${LIMITS.goal} characters`] };
  return { ok: true, value: g };
}
