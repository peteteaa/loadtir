/**
 * Latency histograms with fixed bucket bounds, so shards merge by plain addition and the
 * merged percentiles are exactly what one big run would have produced (to bucket precision).
 *
 * Bucket i counts samples with BOUNDS[i-1] < ms <= BOUNDS[i] (BOUNDS[-1] = 0). The last
 * bucket is +Inf. The k6 script uses the same rule; see bucketIndexSource().
 */
export const BUCKET_BOUNDS_MS = [
  5, 10, 25, 50, 75, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000, Infinity,
] as const;

export const BUCKET_COUNT = BUCKET_BOUNDS_MS.length;
const FINITE_BOUNDS = BUCKET_BOUNDS_MS.slice(0, -1) as number[];

export function bucketIndex(ms: number): number {
  for (let i = 0; i < FINITE_BOUNDS.length; i++) if (ms <= FINITE_BOUNDS[i]!) return i;
  return FINITE_BOUNDS.length;
}

/** The same function as JS source, for the rendered k6 script. */
export function bucketIndexSource(name = "bucketIndex"): string {
  return (
    `const BOUNDS = ${JSON.stringify(FINITE_BOUNDS)};\n` +
    `function ${name}(ms) { for (let i = 0; i < BOUNDS.length; i++) if (ms <= BOUNDS[i]) return i; return BOUNDS.length; }`
  );
}

/** k6 metric names. k6 allows [A-Za-z0-9_]; step ids are already [a-z0-9_]. */
export const metricNames = {
  bucket: (stepId: string, i: number) => `lt_b_${stepId}_${i}`,
  errors: (stepId: string) => `lt_err_${stepId}`,
  errorReason: (stepId: string, reason: string) => `lt_er_${stepId}_${reason}`,
};

export const ERROR_REASONS = ["http_400","http_401","http_403","http_404","http_405","http_408","http_409","http_413","http_415","http_422","http_429","http_4xx_other","http_500","http_502","http_503","http_504","http_5xx_other","http_unexpected","timeout","connection_refused","connection_reset","dns","tls","blocked","network_other","mcp_session","mcp_rpc_error","mcp_tool_error","mcp_bad_response"] as const;
export type ErrorReason = (typeof ERROR_REASONS)[number];

const ERROR_REASON_SET: ReadonlySet<string> = new Set(ERROR_REASONS);
export const isErrorReason = (k: string): k is ErrorReason => ERROR_REASON_SET.has(k);

const NAMED_STATUSES = [400, 401, 403, 404, 405, 408, 409, 413, 415, 422, 429, 500, 502, 503, 504];

/** Why a request already judged failed failed. errorCode is k6's res.error_code (0 if none). */
export function httpErrorReason(status: number, errorCode: number): ErrorReason {
  if (status === 0) {
    if (errorCode === 1050 || errorCode === 1211) return "timeout";
    if (errorCode === 1212) return "connection_refused";
    if (errorCode === 1201 || errorCode === 1220) return "connection_reset";
    if (errorCode === 1110 || errorCode === 1111) return "blocked";
    if (errorCode >= 1100 && errorCode <= 1199) return "dns";
    if (errorCode >= 1300 && errorCode <= 1399) return "tls";
    return "network_other";
  }
  if (NAMED_STATUSES.includes(status)) return `http_${status}` as ErrorReason;
  if (status >= 400 && status <= 499) return "http_4xx_other";
  if (status >= 500 && status <= 599) return "http_5xx_other";
  return "http_unexpected";
}

/** The same function as plain ES2015 JS source, for the rendered k6 script. */
export function httpErrorReasonSource(name = "httpErrorReason"): string {
  return (
    `const NAMED_STATUSES = ${JSON.stringify(NAMED_STATUSES)};\n` +
    `function ${name}(status, errorCode) {\n` +
    `  if (status === 0) {\n` +
    `    if (errorCode === 1050 || errorCode === 1211) return "timeout";\n` +
    `    if (errorCode === 1212) return "connection_refused";\n` +
    `    if (errorCode === 1201 || errorCode === 1220) return "connection_reset";\n` +
    `    if (errorCode === 1110 || errorCode === 1111) return "blocked";\n` +
    `    if (errorCode >= 1100 && errorCode <= 1199) return "dns";\n` +
    `    if (errorCode >= 1300 && errorCode <= 1399) return "tls";\n` +
    `    return "network_other";\n` +
    `  }\n` +
    `  if (NAMED_STATUSES.indexOf(status) >= 0) return "http_" + status;\n` +
    `  if (status >= 400 && status <= 499) return "http_4xx_other";\n` +
    `  if (status >= 500 && status <= 599) return "http_5xx_other";\n` +
    `  return "http_unexpected";\n` +
    `}`
  );
}

export const ERROR_REASON_LABELS: Record<ErrorReason, string> = {
  http_400: "400 Bad Request",
  http_401: "401 Unauthorized",
  http_403: "403 Forbidden",
  http_404: "404 Not Found",
  http_405: "405 Method Not Allowed",
  http_408: "408 Request Timeout",
  http_409: "409 Conflict",
  http_413: "413 Payload Too Large",
  http_415: "415 Unsupported Media Type",
  http_422: "422 Unprocessable Content",
  http_429: "429 Too Many Requests",
  http_4xx_other: "other 4xx status",
  http_500: "500 Internal Server Error",
  http_502: "502 Bad Gateway",
  http_503: "503 Service Unavailable",
  http_504: "504 Gateway Timeout",
  http_5xx_other: "other 5xx status",
  http_unexpected: "unexpected status (the step expected a different one)",
  timeout: "timed out (no response within 15 s)",
  connection_refused: "connection refused",
  connection_reset: "connection reset by the server",
  dns: "DNS lookup failed",
  tls: "TLS/certificate error",
  blocked: "blocked: the address is private or not allowed",
  network_other: "other network error",
  mcp_session: "MCP session couldn't be started (initialize failed)",
  mcp_rpc_error: "MCP JSON-RPC error response",
  mcp_tool_error: "MCP tool returned isError",
  mcp_bad_response: "MCP reply missing or unreadable",
};

/** One step's counts from one shard, or merged across shards. */
export interface StepCounts {
  errors: number;
  /** Length BUCKET_COUNT. Total requests = sum. */
  buckets: number[];
  /** Failed requests by reason; only non-zero entries. May be absent (older summaries). */
  errorReasons?: Partial<Record<ErrorReason, number>>;
}

/** What each shard's handleSummary writes to S3. */
export interface ShardSummary {
  version: 1;
  shard: number;
  /** Wall-clock length of the shard's test, from k6's state.testRunDurationMs. */
  testRunDurationMs: number;
  steps: Record<string, StepCounts>;
  /** k6's own top-level numbers, kept for debugging; not used in the math. */
  k6: { iterations: number; droppedIterations: number; vusMax: number };
}

export function emptyCounts(): StepCounts {
  return { errors: 0, buckets: new Array<number>(BUCKET_COUNT).fill(0) };
}

export function totalRequests(c: StepCounts): number {
  return c.buckets.reduce((a, b) => a + b, 0);
}

/** Sums shards per step. Throws on malformed input instead of silently producing bad stats. */
export function mergeShards(shards: ShardSummary[]): Record<string, StepCounts> {
  const out: Record<string, StepCounts> = {};
  for (const s of shards) {
    if (s.version !== 1) throw new Error(`shard ${s.shard}: unknown summary version ${String(s.version)}`);
    for (const [stepId, c] of Object.entries(s.steps)) {
      if (c.buckets.length !== BUCKET_COUNT) {
        throw new Error(`shard ${s.shard} step ${stepId}: expected ${BUCKET_COUNT} buckets, got ${c.buckets.length}`);
      }
      const acc = (out[stepId] ??= emptyCounts());
      acc.errors += c.errors;
      for (const [k, n] of Object.entries(c.errorReasons ?? {})) {
        if (!isErrorReason(k)) throw new Error(`shard ${s.shard} step ${stepId}: unknown error reason ${k}`);
        if (!Number.isInteger(n) || n < 0) throw new Error(`shard ${s.shard} step ${stepId}: bad count ${n} for ${k}`);
        if (n === 0) continue;
        const r = (acc.errorReasons ??= {});
        r[k] = (r[k] ?? 0) + n;
      }
      c.buckets.forEach((n, i) => {
        if (!Number.isFinite(n) || n < 0) throw new Error(`shard ${s.shard} step ${stepId}: bad count ${n}`);
        acc.buckets[i]! += n;
      });
    }
  }
  return out;
}

/**
 * Quantile q in (0, 1], linearly interpolated inside the bucket that holds the q-th sample
 * (the Prometheus histogram_quantile rule). Returns null with no samples. A quantile that
 * lands in the +Inf bucket returns 10000, meaning "at least 10 s"; see isOverflow().
 */
export function percentile(buckets: readonly number[], q: number): number | null {
  if (!(q > 0 && q <= 1)) throw new RangeError(`quantile must be in (0, 1], got ${q}`);
  const total = buckets.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const rank = q * total;
  let cum = 0;
  for (let i = 0; i < BUCKET_COUNT; i++) {
    const n = buckets[i] ?? 0;
    if (n > 0 && cum + n >= rank) {
      const lo = i === 0 ? 0 : BUCKET_BOUNDS_MS[i - 1]!;
      const hi = BUCKET_BOUNDS_MS[i]!;
      if (hi === Infinity) return lo;
      return lo + ((rank - cum) / n) * (hi - lo);
    }
    cum += n;
  }
  return FINITE_BOUNDS[FINITE_BOUNDS.length - 1]!;
}

export function isOverflow(ms: number | null): boolean {
  return ms !== null && ms >= FINITE_BOUNDS[FINITE_BOUNDS.length - 1]!;
}

export interface StepStats {
  requests: number;
  errors: number;
  errorRate: number;
  rps: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  /** Failed requests by reason; {} when none. Optional because stored/DTO results don't carry it. */
  errorReasons?: Partial<Record<ErrorReason, number>>;
}

const round1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);

export function stepStats(c: StepCounts, durationSec: number): StepStats {
  const requests = totalRequests(c);
  return {
    requests,
    errors: c.errors,
    errorRate: requests ? c.errors / requests : 0,
    rps: durationSec > 0 ? Math.round((requests / durationSec) * 100) / 100 : 0,
    p50Ms: round1(percentile(c.buckets, 0.5)),
    p95Ms: round1(percentile(c.buckets, 0.95)),
    p99Ms: round1(percentile(c.buckets, 0.99)),
    errorReasons: { ...(c.errorReasons ?? {}) },
  };
}
