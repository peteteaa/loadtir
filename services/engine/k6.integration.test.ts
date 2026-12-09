/**
 * The load engine end to end on this machine: render a plan, run the script with real k6
 * (two shards in parallel) against the real demo target, merge the shard summaries, and check
 * the merged histograms against k6's own raw per-request timings.
 *
 * Skipped when k6 isn't installed or the demo target isn't checked out. demo-target/ is a
 * local-only fixture that isn't committed (see .gitignore), so a fresh clone skips this test.
 * Takes ~20 s.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { lookup } from "node:dns/promises";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUCKET_COUNT, bucketIndex, type ShardSummary } from "@lt/shared/histogram";
import type { Plan } from "@lt/shared/plan";
import { mergeRun } from "./merge";
import { renderScript } from "./render";

const run = promisify(execFile);

// Loaded by path at run time, so the repo typechecks and runs without the demo target.
const DEMO_SERVER = fileURLToPath(new URL("../../demo-target/src/server.ts", import.meta.url));
const hasDemo = existsSync(DEMO_SERVER);
type DemoServer = { server: Server; close(): Promise<void> };
type CreateDemoServer = (opts?: { latencyScale?: number; mcpJsonResponse?: boolean }) => DemoServer;
const hasK6 = (() => {
  try {
    execFileSync("k6", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

interface RawPoint {
  name: string;
  status: string;
  ms: number;
}

/** k6 --out json: one JSON object per line; keep http_req_duration points. */
function rawDurations(file: string): RawPoint[] {
  const out: RawPoint[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"http_req_duration"')) continue;
    const j = JSON.parse(line);
    if (j.type === "Point" && j.metric === "http_req_duration") {
      out.push({ name: j.data.tags.name, status: j.data.tags.status, ms: j.data.value });
    }
  }
  return out;
}

/** The sample a quantile names, by the same rank rule percentile() uses: the ceil(q·n)-th. */
function exactQuantile(sorted: number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
}

async function runShards(plan: Plan, baseUrl: string, kind: "rest" | "mcp", allowPrivateNetworks = true) {
  const dir = mkdtempSync(join(tmpdir(), "lt-k6-"));
  const script = join(dir, "script.js");
  writeFileSync(script, renderScript(plan, { kind, baseUrl }, { allowPrivateNetworks }).script);
  await Promise.all(
    Array.from({ length: plan.shards }, (_, i) =>
      run(
        "k6",
        ["run", "--quiet", "--no-usage-report", "-e", `LT_SHARD=${i}`, "-e", `LT_SUMMARY_PATH=${join(dir, `shard-${i}.json`)}`, "--out", `json=${join(dir, `raw-${i}.json`)}`, script],
        { maxBuffer: 16 * 1024 * 1024 },
      ),
    ),
  );
  const summaries: ShardSummary[] = [];
  const raw: RawPoint[] = [];
  for (let i = 0; i < plan.shards; i++) {
    summaries.push(JSON.parse(readFileSync(join(dir, `shard-${i}.json`), "utf8")));
    raw.push(...rawDurations(join(dir, `raw-${i}.json`)));
  }
  return { summaries, raw };
}

/** The checks that prove the counters and the merge lose nothing. */
function expectReasonsSumToErrors(result: { steps: Array<{ stepId: string; errors: number; errorReasons?: Record<string, number | undefined> }> }) {
  for (const s of result.steps) {
    const sum = Object.values(s.errorReasons ?? {}).reduce<number>((a, n) => a + (n ?? 0), 0);
    expect(sum, `error reasons for ${s.stepId}`).toBe(s.errors);
  }
}

function expectHistogramsMatchRaw(plan: Plan, summaries: ShardSummary[], raw: RawPoint[]) {
  const { counts, result } = mergeRun(plan, summaries);
  expect(result.missingShards).toEqual([]);
  for (const s of summaries) expect(s.k6.droppedIterations).toBe(0);

  for (const step of plan.steps) {
    const samples = raw.filter((p) => p.name === step.id).map((p) => p.ms);
    // Bucket-for-bucket identical to bucketing k6's raw timings ourselves.
    const fromRaw = new Array<number>(BUCKET_COUNT).fill(0);
    for (const ms of samples) fromRaw[bucketIndex(ms)]!++;
    expect(counts[step.id]!.buckets, `buckets for ${step.id}`).toEqual(fromRaw);

    // Each estimated percentile lands in the same bucket as the exact one.
    const stats = result.steps.find((s) => s.stepId === step.id)!;
    expect(stats.requests).toBe(samples.length);
    const sorted = [...samples].sort((a, b) => a - b);
    for (const [q, est] of [[0.5, stats.p50Ms], [0.95, stats.p95Ms], [0.99, stats.p99Ms]] as const) {
      const exactBucket = bucketIndex(exactQuantile(sorted, q));
      if (exactBucket === BUCKET_COUNT - 1) expect(est).toBe(10000);
      else expect(bucketIndex(est!), `p${q * 100} bucket for ${step.id}`).toBe(exactBucket);
    }
  }
  if (process.env.LT_K6_VERBOSE) {
    console.log(plan.title, JSON.stringify(result.totals));
    for (const s of result.steps) console.log(`  ${s.label.padEnd(36)} n=${s.requests} err=${s.errors} p50=${s.p50Ms} p95=${s.p95Ms} p99=${s.p99Ms}`);
  }
  return result;
}

describe.skipIf(!hasK6 || !hasDemo)("k6 against the demo target", () => {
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

  it("REST, 2 shards: merged histograms equal k6's raw timings, and the slow endpoint stands out", async () => {
    const plan: Plan = {
      version: 1,
      title: "Demo shop mix",
      targetKind: "rest",
      shards: 2,
      load: { startRps: 10, stages: [{ durationSec: 4, targetRps: 40 }, { durationSec: 8, targetRps: 40 }], maxVUs: 60 },
      steps: [
        { id: "list", kind: "http", method: "GET", path: "/products", query: { limit: "10" }, weight: 5 },
        { id: "get", kind: "http", method: "GET", path: "/products/7", weight: 3 },
        { id: "cart", kind: "http", method: "POST", path: "/cart/items", body: { productId: 3, quantity: 2 }, expectStatus: [201], weight: 1 },
        { id: "missing", kind: "http", method: "GET", path: "/products/99999", expectStatus: [404], weight: 1 },
        { id: "report", kind: "http", method: "GET", path: "/reports/sales", query: { days: "7" }, weight: 2 },
      ],
    };
    const { summaries, raw } = await runShards(plan, urls[0]!, "rest");
    expect(summaries.map((s) => s.shard)).toEqual([0, 1]);
    const result = expectHistogramsMatchRaw(plan, summaries, raw);

    // Errors: what k6 saw on the wire, judged by each step's expected statuses. None expected.
    for (const step of plan.steps) {
      const expected = step.kind === "http" && step.expectStatus ? step.expectStatus.map(String) : null;
      const wireErrors = raw.filter(
        (p) => p.name === step.id && (expected ? !expected.includes(p.status) : !(Number(p.status) >= 200 && Number(p.status) < 400)),
      ).length;
      const stats = result.steps.find((s) => s.stepId === step.id)!;
      expect(stats.errors, `errors for ${step.id}`).toBe(wireErrors);
      expect(stats.errors, `errors for ${step.id} (statuses ${JSON.stringify(Object.fromEntries(Object.entries(stats.errorReasons ?? {}).filter(([, n]) => n)))})`).toBe(0);
    }
    expectReasonsSumToErrors(result);

    // Arrivals: (10+40)/2·4 + 40·8 = 420, split across both shards.
    expect(result.totals.requests).toBeGreaterThan(420 * 0.9);
    expect(result.totals.requests).toBeLessThan(420 * 1.1);
    const p95 = (id: string) => result.steps.find((s) => s.stepId === id)!.p95Ms!;
    expect(p95("report")).toBeGreaterThan(250);
    expect(p95("report")).toBeGreaterThan(5 * p95("list"));
  }, 120_000);

  it.each([
    ["SSE", 0],
    ["JSON", 1],
  ])("MCP over streamable HTTP (%s responses): sessions work and every tool call counts", async (_mode, i) => {
    const plan: Plan = {
      version: 1,
      title: "Demo MCP mix",
      targetKind: "mcp",
      shards: 1,
      load: { startRps: 5, stages: [{ durationSec: 6, targetRps: 15 }, { durationSec: 4, targetRps: 15 }], maxVUs: 30 },
      steps: [
        { id: "search", kind: "mcp", tool: "search_products", arguments: { query: "lamp", limit: 5 }, weight: 3 },
        { id: "product", kind: "mcp", tool: "get_product", arguments: { id: 7 }, weight: 2 },
        { id: "report", kind: "mcp", tool: "generate_report", arguments: { days: 7 }, weight: 1 },
      ],
    };
    const { summaries, raw } = await runShards(plan, `${urls[i]!}/mcp`, "mcp");
    const result = expectHistogramsMatchRaw(plan, summaries, raw);
    for (const s of result.steps) expect(s.errors, `errors for ${s.stepId}`).toBe(0);
    expectReasonsSumToErrors(result);
    // (5+15)/2·6 + 15·4 = 120 tool calls; session setup requests are tagged separately.
    expect(result.totals.requests).toBeGreaterThan(120 * 0.88);
    expect(result.totals.requests).toBeLessThan(120 * 1.12);
    const initialize = raw.filter((p) => p.name === "mcp_initialize");
    expect(initialize.length).toBeGreaterThan(0);
    expect(initialize.length).toBeLessThanOrEqual(summaries[0]!.k6.vusMax);
    expect(initialize.every((p) => p.status === "200")).toBe(true);
  }, 120_000);

  it("REST perStep: every step gets the full rate on its own", async () => {
    const plan: Plan = {
      version: 1,
      title: "Demo per-step rate",
      targetKind: "rest",
      shards: 1,
      load: { startRps: 10, stages: [{ durationSec: 6, targetRps: 10 }], maxVUs: 20, rateScope: "perStep" },
      steps: [
        { id: "list", kind: "http", method: "GET", path: "/products", query: { limit: "10" }, weight: 90 },
        { id: "get", kind: "http", method: "GET", path: "/products/7", weight: 1 },
      ],
    };
    const { summaries, raw } = await runShards(plan, urls[0]!, "rest");
    const result = expectHistogramsMatchRaw(plan, summaries, raw);
    // 10 rps x 6 s = 60 per step (not 60 split by weight, which would give ~54 / ~1).
    const counts = Object.fromEntries(result.steps.map((s) => [s.stepId, s.requests]));
    console.log("perStep counts", JSON.stringify(counts));
    for (const step of plan.steps) {
      expect(counts[step.id], `requests for ${step.id}`).toBeGreaterThan(60 * 0.85);
      expect(counts[step.id], `requests for ${step.id}`).toBeLessThan(60 * 1.15);
    }
    for (const s of result.steps) expect(s.errors, `errors for ${s.stepId}`).toBe(0);
  }, 60_000);

  it("refuses a public hostname that resolves to a private address (DNS rebinding)", async (ctx) => {
    // 127.0.0.1.nip.io is public DNS for 127.0.0.1, where the demo target really is listening.
    // It passes the static host check, so only k6's IP blocklist can stop it.
    const host = "127.0.0.1.nip.io";
    const resolved = await lookup(host).catch(() => null);
    if (resolved?.address !== "127.0.0.1") return ctx.skip();
    const port = new URL(urls[0]!).port;
    const plan: Plan = {
      version: 1,
      title: "Rebinding check",
      targetKind: "rest",
      shards: 1,
      load: { startRps: 5, stages: [{ durationSec: 3, targetRps: 5 }], maxVUs: 5 },
      steps: [{ id: "list", kind: "http", method: "GET", path: "/products", weight: 1 }],
    };
    const blocked = mergeRun(plan, (await runShards(plan, `http://${host}:${port}`, "rest", false)).summaries).result;
    expect(blocked.totals.requests).toBeGreaterThan(0);
    expect(blocked.totals.errors).toBe(blocked.totals.requests);
    expectReasonsSumToErrors(blocked);
    for (const st of blocked.steps) expect(st.errorReasons).toEqual(st.errors ? { blocked: st.errors } : {});
    // Control: the same target with the blocklist off succeeds, so the failures above are the
    // blocklist's doing, not a connectivity problem.
    const open = mergeRun(plan, (await runShards(plan, `http://${host}:${port}`, "rest", true)).summaries).result;
    expect(open.totals.requests).toBeGreaterThan(0);
    expect(open.totals.errors).toBe(0);
  }, 120_000);
});
