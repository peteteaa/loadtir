/**
 * Plan → k6 script. One script per run; each Fargate task runs it with LT_SHARD set to its
 * index and LT_SUMMARY_PATH set to where handleSummary writes the ShardSummary JSON.
 *
 * Safety: the plan can only choose paths, never hosts. Every URL is built from the target's
 * base URL (read from the DB at run time) and re-checked; redirects are off so a target can't
 * bounce the load elsewhere; and k6's dialer refuses private, loopback and metadata IPs, which
 * also covers hostnames that resolve to them.
 */
import { isForbiddenHost } from "@lt/shared/api";
import { BUCKET_COUNT, ERROR_REASONS, bucketIndexSource, httpErrorReasonSource } from "@lt/shared/histogram";
import { TOKEN_PLACEHOLDER, isPerStep, planNeedsToken, shardLoad, splitStepVUs, totalDurationSec, validatePlan, type Plan, type TargetKind } from "@lt/shared/plan";

export interface RenderTarget {
  kind: TargetKind;
  baseUrl: string;
}

export interface RenderOptions {
  /**
   * Tests only: lets k6 reach 127.0.0.1 so the integration test can hit a local demo target.
   * render-script never sets it.
   */
  allowPrivateNetworks?: boolean;
  /** The run's auth token. Replaces {{token}} in http header and query values. Required if the plan uses it. */
  authToken?: string;
}

export interface RenderedScript {
  script: string;
  shards: number;
  durationSec: number;
}

/** Ranges k6 must never connect to (CIDRs for k6's blacklistIPs option). */
export const BLOCKED_CIDRS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16", // EC2/ECS metadata
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
];

export const REQUEST_TIMEOUT = "15s";
export const MCP_PROTOCOL_VERSION = "2025-06-18";

function parseBase(baseUrl: string, opts: RenderOptions): URL {
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new Error("target base URL must be http(s)");
  if (base.username || base.password || base.search || base.hash) {
    throw new Error("target base URL must not have credentials, a query or a fragment");
  }
  if (!opts.allowPrivateNetworks && isForbiddenHost(base.hostname)) {
    throw new Error("target base URL points at a private or local address");
  }
  return base;
}

/**
 * base + path (+ query), then proven to still be on the target: same origin, and under the
 * base path. WHATWG URL parsing resolves "%2e%2e" as "..", so this check runs on the result.
 */
export function buildStepUrl(base: URL, path: string, query?: Record<string, string>): string {
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error(`bad step path ${JSON.stringify(path)}`);
  const basePath = base.pathname.replace(/\/+$/, "");
  const url = new URL(base.origin + basePath + path);
  const underBase = basePath === "" || url.pathname === basePath || url.pathname.startsWith(basePath + "/");
  if (url.origin !== base.origin || !underBase || url.username || url.password) {
    throw new Error(`step path ${JSON.stringify(path)} escapes the target`);
  }
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.append(k, v);
  return url.toString();
}

/** JSON is valid JS except for U+2028/U+2029 in older engines; escape them for Sobek. */
const js = (v: unknown) => JSON.stringify(v).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

export function renderScript(plan: Plan, target: RenderTarget, opts: RenderOptions = {}): RenderedScript {
  const v = validatePlan(plan, { targetKind: target.kind });
  if (!v.ok) throw new Error(`invalid plan: ${v.errors.join("; ")}`);
  const base = parseBase(target.baseUrl, opts);
  if (planNeedsToken(plan) && !opts.authToken) throw new Error("this plan needs an auth token and none was given");
  // Substituted before JSON-encoding, so quotes, backslashes and newlines in the token are escaped.
  const fill = (values: Record<string, string> | undefined): Record<string, string> | undefined =>
    values && Object.fromEntries(Object.entries(values).map(([k, x]) => [k, x.replaceAll(TOKEN_PLACEHOLDER, () => opts.authToken ?? "")]));

  const steps = plan.steps.map((s) => {
    if (s.kind === "http") {
      const headers: Record<string, string> = { ...(fill(s.headers) ?? {}) };
      let body: string | null = null;
      if (s.body !== undefined) {
        body = JSON.stringify(s.body);
        if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";
      }
      return {
        id: s.id,
        kind: "http",
        method: s.method,
        url: buildStepUrl(base, s.path, fill(s.query)),
        body,
        headers,
        expect: s.expectStatus ?? null,
      };
    }
    return { id: s.id, kind: "mcp", tool: s.tool, args: s.arguments };
  });

  const perStep = isPerStep(plan);
  const loads = Array.from({ length: plan.shards }, (_, i) => {
    const l = shardLoad(plan, i);
    return perStep ? { ...l, stepVUs: splitStepVUs(l.maxVUs, plan.steps.length) } : l;
  });
  const mcpUrl = target.kind === "mcp" ? base.toString() : null;

  // perStep: one scenario per step, each at the shard's full rate, with its own share of the shard's VUs.
  const scenariosSource = perStep
    ? plan.steps
        .map(
          (st, i) => `    ${js("step_" + st.id)}: {
      executor: "ramping-arrival-rate",
      exec: "perStep",
      startRate: LOAD.startRatePerMin,
      timeUnit: "1m",
      preAllocatedVUs: LOAD.stepVUs[${i}].preAllocatedVUs,
      maxVUs: LOAD.stepVUs[${i}].maxVUs,
      stages: LOAD.stages.map((s) => ({ duration: s.durationSec + "s", target: s.targetPerMin })),
      gracefulStop: "20s",
    },`,
        )
        .join("\n")
    : `    load: {
      executor: "ramping-arrival-rate",
      startRate: LOAD.startRatePerMin,
      timeUnit: "1m",
      preAllocatedVUs: LOAD.preAllocatedVUs,
      maxVUs: LOAD.maxVUs,
      stages: LOAD.stages.map((s) => ({ duration: s.durationSec + "s", target: s.targetPerMin })),
      gracefulStop: "20s",
    },`;

  const script = `// Generated by LoadTester for plan ${js(plan.title)}. Do not edit.
import http from "k6/http";
import { Counter } from "k6/metrics";
import exec from "k6/execution";

const SHARD = parseInt(__ENV.LT_SHARD || "0", 10);
const LOADS = ${js(loads)};
const LOAD = LOADS[SHARD];
if (!LOAD) throw new Error("LT_SHARD " + __ENV.LT_SHARD + " is out of range");
const STEPS = ${js(steps)};
const MCP_URL = ${js(mcpUrl)};
const TIMEOUT = ${js(REQUEST_TIMEOUT)};
const BUCKETS = ${BUCKET_COUNT};
${bucketIndexSource("bucketIndex")}
const REASONS = ${js(ERROR_REASONS)};
${httpErrorReasonSource("httpErrorReason")}

// One counter per (step, bucket) plus an error counter per step. Counters sum exactly across
// shards, which is what lets the merge step produce exact merged percentiles (to bucket precision).
const B = {};
const E = {};
const R = {};
for (const s of STEPS) {
  B[s.id] = [];
  for (let i = 0; i < BUCKETS; i++) B[s.id].push(new Counter("lt_b_" + s.id + "_" + i));
  E[s.id] = new Counter("lt_err_" + s.id);
  R[s.id] = {};
  for (const reason of REASONS) R[s.id][reason] = new Counter("lt_er_" + s.id + "_" + reason);
}

// Total mode: the rate is split evenly between steps (weights are ignored) by round-robin on this
// shard's iteration counter. Each shard is its own k6 instance, so each round-robins on its own.
function pick() {
  return STEPS[exec.scenario.iterationInTest % STEPS.length];
}

// reason is null on success, else one of REASONS.
function record(step, durationMs, reason) {
  B[step.id][bucketIndex(durationMs)].add(1);
  if (reason) {
    E[step.id].add(1);
    R[step.id][reason].add(1);
  }
}

export const options = {
  scenarios: {
${scenariosSource}
  },
  maxRedirects: 0,
  ${opts.allowPrivateNetworks ? "// blacklistIPs omitted: test render with allowPrivateNetworks" : `blacklistIPs: ${js(BLOCKED_CIDRS)},`}
  discardResponseBodies: true,
  userAgent: "LoadTester/1.0 (k6)",
  summaryTrendStats: ["avg", "p(95)"],
};

function httpStep(s) {
  const res = http.request(s.method, s.url, s.body, {
    headers: s.headers,
    timeout: TIMEOUT,
    tags: { name: s.id },
  });
  const ok = s.expect ? s.expect.indexOf(res.status) >= 0 : res.status >= 200 && res.status < 400;
  record(s, res.timings.duration, ok ? null : httpErrorReason(res.status, res.error_code || 0));
}

// ---- MCP over streamable HTTP: one session per VU, created lazily, replaced if the server drops it.
let mcp = null;
let rpcId = 0;

function mcpHeaders() {
  const h = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (mcp && mcp.sid) h["Mcp-Session-Id"] = mcp.sid;
  if (mcp && mcp.ver) h["MCP-Protocol-Version"] = mcp.ver;
  return h;
}

// A POST's reply is either one JSON-RPC message or an SSE stream of them.
function rpcMessage(res, id) {
  const ct = String(res.headers["Content-Type"] || "");
  const body = String(res.body || "");
  const msgs = [];
  if (ct.indexOf("text/event-stream") >= 0) {
    for (const ev of body.split(/\\r?\\n\\r?\\n/)) {
      const data = ev
        .split(/\\r?\\n/)
        .filter((l) => l.indexOf("data:") === 0)
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\\n");
      if (data) {
        try { msgs.push(JSON.parse(data)); } catch (e) {}
      }
    }
  } else {
    try {
      const j = JSON.parse(body);
      if (Array.isArray(j)) msgs.push(...j); else msgs.push(j);
    } catch (e) {}
  }
  for (const m of msgs) if (m && m.id === id) return m;
  return null;
}

function mcpPost(payload, tag) {
  return http.post(MCP_URL, JSON.stringify(payload), {
    headers: mcpHeaders(),
    responseType: "text",
    timeout: TIMEOUT,
    tags: { name: tag },
  });
}

// Returns null on success, or { res, reason } for the failed response (so its time is still recorded).
function mcpConnect() {
  mcp = null;
  const id = ++rpcId;
  const res = mcpPost(
    {
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: { protocolVersion: ${js(MCP_PROTOCOL_VERSION)}, capabilities: {}, clientInfo: { name: "loadtester-k6", version: "1.0" } },
    },
    "mcp_initialize",
  );
  const msg = res.status === 200 ? rpcMessage(res, id) : null;
  if (!msg || !msg.result) {
    return { res, reason: res.status === 200 ? "mcp_session" : httpErrorReason(res.status, res.error_code || 0) };
  }
  mcp = { sid: res.headers["Mcp-Session-Id"] || null, ver: msg.result.protocolVersion || ${js(MCP_PROTOCOL_VERSION)} };
  mcpPost({ jsonrpc: "2.0", method: "notifications/initialized" }, "mcp_initialized");
  return null;
}

function mcpStep(s) {
  if (!mcp) {
    const failed = mcpConnect();
    if (failed) return record(s, failed.res.timings.duration, failed.reason);
  }
  const id = ++rpcId;
  const res = mcpPost({ jsonrpc: "2.0", id, method: "tools/call", params: { name: s.tool, arguments: s.args } }, s.id);
  if (res.status === 404 || res.status === 400) mcp = null; // session gone; reconnect next iteration
  const msg = res.status === 200 ? rpcMessage(res, id) : null;
  let reason = null;
  if (res.status !== 200) reason = httpErrorReason(res.status, res.error_code || 0);
  else if (!msg) reason = "mcp_bad_response";
  else if (msg.error) reason = "mcp_rpc_error";
  else if (msg.result && msg.result.isError) reason = "mcp_tool_error";
  record(s, res.timings.duration, reason);
}

function run(s) {
  if (s.kind === "http") httpStep(s);
  else mcpStep(s);
}

${perStep ? `// perStep mode: each scenario is named "step_<id>"; run the step it belongs to.
const BY_SCENARIO = {};
for (const s of STEPS) BY_SCENARIO["step_" + s.id] = s;
export function perStep() {
  run(BY_SCENARIO[exec.scenario.name]);
}
` : `export default function () {
  run(pick());
}
`}
export function handleSummary(data) {
  // Counters that never received a sample are absent from data.metrics.
  const count = (name) => (data.metrics[name] ? data.metrics[name].values.count : 0);
  const steps = {};
  for (const s of STEPS) {
    const buckets = [];
    for (let i = 0; i < BUCKETS; i++) buckets.push(count("lt_b_" + s.id + "_" + i));
    const errorReasons = {};
    for (const reason of REASONS) {
      const n = count("lt_er_" + s.id + "_" + reason);
      if (n > 0) errorReasons[reason] = n;
    }
    steps[s.id] = { errors: count("lt_err_" + s.id), buckets, errorReasons };
  }
  const summary = {
    version: 1,
    shard: SHARD,
    testRunDurationMs: data.state.testRunDurationMs,
    steps,
    k6: {
      iterations: count("iterations"),
      droppedIterations: count("dropped_iterations"),
      vusMax: data.metrics.vus_max ? data.metrics.vus_max.values.max : 0,
    },
  };
  const out = {};
  out[__ENV.LT_SUMMARY_PATH || "summary.json"] = JSON.stringify(summary);
  out.stdout = "loadtester shard " + SHARD + ": iterations=" + summary.k6.iterations +
    " dropped=" + summary.k6.droppedIterations + " vusMax=" + summary.k6.vusMax + "\\n";
  return out;
}
`;

  return { script, shards: plan.shards, durationSec: totalDurationSec(plan) };
}
