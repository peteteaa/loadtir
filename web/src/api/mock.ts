/**
 * In-memory mock of the API. It obeys the same contract and rules as the real one
 * (packages/shared/src/api.ts): same validators, same status codes, same shapes.
 * Time is simulated: statuses are computed from elapsed time on every read.
 */
import {
  validateCreateTarget,
  validateGoal,
  type CreateRunBody,
  type CreateTargetBody,
  type CreateTestBody,
  type RunDetailDto,
  type RunResultsDto,
  type RunSummaryDto,
  type RunTotals,
  type StepResultDto,
  type TargetDto,
  type TestDetailDto,
  type TestSummaryDto,
} from "@lt/shared/api";
import { ACTIVE_RUN_STATUSES, type RunStatus, type TestStatus } from "@lt/shared/contracts";
import { BUCKET_BOUNDS_MS, BUCKET_COUNT, stepStats, totalRequests } from "@lt/shared/histogram";
import { CAPS, checkAuthToken, isPerStep, planNeedsToken, stepLabel, totalDurationSec, validatePlan, type Plan, type PlanStep } from "@lt/shared/plan";
import { ApiRequestError } from "./errors";
import type { Api } from "./types";

export const PLANNING_MS = 3000;
/** Cumulative end of each run phase, ms since the run was created. */
export const RUN_TIMELINE = { queued: 2000, running: 14000, merging: 16500, reporting: 20000 } as const;

export interface MockOptions {
  now?: () => number;
  /** Fake latency range per call in ms; [0, 0] disables it. */
  latencyMs?: [number, number];
  seed?: boolean;
}

interface TestRec {
  id: string;
  targetId: string;
  goal: string;
  createdAt: number;
  updatedAt: number;
  /** Planning resolves at this time. */
  planAt: number;
  willFail: boolean;
  resolved: boolean;
  status: TestStatus;
  plan: Plan | null;
  planSource: "ai" | "user" | null;
  planError: string | null;
}

interface RunRec {
  id: string;
  testId: string;
  plan: Plan;
  createdAt: number;
  /** Seeded runs have a fixed outcome; others are simulated from elapsed time. */
  fixed?: { status: RunStatus; error: string | null };
}

const iso = (ms: number) => new Date(ms).toISOString();

// ---- fake AI planner ----

export function draftPlan(kind: "rest" | "mcp", goal: string): Plan {
  const rpsMatch = goal.match(/(\d+)\s*(?:rps|req(?:uest)?s?\s*(?:\/|per)\s*s)/i);
  const durMatch = goal.match(/(\d+)\s*(min|minute|minutes|s|sec|seconds)\b/i);
  const peak = Math.min(CAPS.maxRps, Math.max(1, rpsMatch ? Number(rpsMatch[1]) : 50));
  let total = durMatch ? Number(durMatch[1]) * (/^m/i.test(durMatch[2]!) ? 60 : 1) : 120;
  total = Math.min(CAPS.maxDurationSec, Math.max(10, total));
  const ramp = Math.max(1, Math.round(total * 0.25));
  const hold = Math.max(1, total - ramp);
  const maxVUs = Math.min(CAPS.maxVUs, Math.max(4, Math.ceil(peak / 2)));
  const shards = Math.min(CAPS.maxShards, peak > 200 ? 4 : peak > 100 ? 2 : 1);
  const steps: PlanStep[] =
    kind === "rest"
      ? [
          { id: "list_products", kind: "http", method: "GET", path: "/products", query: { limit: "20" }, weight: 1 },
          { id: "get_product", kind: "http", method: "GET", path: "/products/42", weight: 1 },
          { id: "add_to_cart", kind: "http", method: "POST", path: "/cart/items", body: { productId: 42, qty: 1 }, weight: 1, expectStatus: [200, 201] },
          { id: "sales_report", kind: "http", method: "GET", path: "/reports/sales", weight: 1 },
        ]
      : [
          { id: "search_products", kind: "mcp", tool: "search_products", arguments: { query: "shoes" }, weight: 1 },
          { id: "get_product", kind: "mcp", tool: "get_product", arguments: { id: 42 }, weight: 1 },
          { id: "generate_report", kind: "mcp", tool: "generate_report", arguments: { period: "month" }, weight: 1 },
        ];
  return {
    version: 1,
    title: `Ramp to ${peak} rps for ${Math.round(total / 6) / 10} min`,
    targetKind: kind,
    load: { startRps: Math.min(5, peak), stages: [{ durationSec: ramp, targetRps: peak }, { durationSec: hold, targetRps: peak }], maxVUs },
    shards: Math.min(shards, maxVUs),
    steps,
    thresholds: { p95Ms: 500, maxErrorRate: 0.01 },
    notes: `Drafted from the goal: "${goal.slice(0, 200)}". Traffic is split evenly across the steps; the last step is the heaviest and is the one to watch.`,
  };
}

// ---- fake results ----

function erf(x: number): number {
  const s = Math.sign(x);
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return s * y;
}
const normCdf = (z: number) => 0.5 * (1 + erf(z / Math.SQRT2));

/** Bucket counts for `total` samples from a lognormal(median, sigma), with `overflowFrac` forced past 10 s. */
export function makeBuckets(total: number, medianMs: number, sigma: number, overflowFrac = 0): number[] {
  const out = new Array<number>(BUCKET_COUNT).fill(0);
  const finiteTotal = total * (1 - overflowFrac);
  let prev = 0;
  let used = 0;
  for (let i = 0; i < BUCKET_COUNT - 1; i++) {
    const cdf = normCdf((Math.log(BUCKET_BOUNDS_MS[i]!) - Math.log(medianMs)) / sigma);
    const n = Math.round(finiteTotal * (cdf - prev));
    out[i] = n;
    used += n;
    prev = cdf;
  }
  out[BUCKET_COUNT - 1] = Math.max(0, total - used);
  return out;
}

function averageRps(plan: Plan): number {
  let t = 0;
  let area = 0;
  let prev = plan.load.startRps;
  for (const s of plan.load.stages) {
    area += ((prev + s.targetRps) / 2) * s.durationSec;
    prev = s.targetRps;
    t += s.durationSec;
  }
  return t ? area / t : 0;
}

export function simulateResults(runId: string, plan: Plan, status: RunStatus): RunResultsDto {
  const durationSec = totalDurationSec(plan);
  const perStep = isPerStep(plan);
  // Steps always split the total evenly; perStep makes the total rate x steps (each step gets the full rate).
  const requestsTotal = Math.round(averageRps(plan) * durationSec * 0.97 * (perStep ? plan.steps.length : 1));
  const last = plan.steps.length - 1;
  const steps: StepResultDto[] = plan.steps.map((step, i) => {
    const total = Math.round(requestsTotal / plan.steps.length);
    const slow = last > 0 && i === last;
    const buckets = slow
      ? makeBuckets(total, 900, 0.55, 0.003)
      : i === 0
        ? makeBuckets(total, 35, 0.5)
        : makeBuckets(total, 110, 0.55);
    const errors = Math.round(total * (slow ? 0.03 : i === 0 ? 0.001 : 0.004));
    return { stepId: step.id, label: stepLabel(step), buckets, ...stepStats({ errors, buckets }, durationSec) };
  });
  return { runId, status, durationSec, totals: totalsOf(steps, durationSec), steps, bucketBoundsMs: BUCKET_BOUNDS_MS.slice(0, -1) as number[] };
}

function totalsOf(steps: StepResultDto[], durationSec: number): RunTotals {
  const requests = steps.reduce((a, s) => a + totalRequests({ errors: 0, buckets: s.buckets }), 0);
  const errors = steps.reduce((a, s) => a + s.errors, 0);
  return { requests, errors, errorRate: requests ? errors / requests : 0, rps: durationSec ? Math.round((requests / durationSec) * 100) / 100 : 0 };
}

function reportFor(plan: Plan, results: RunResultsDto): string {
  const worst = [...results.steps].sort((a, b) => (b.p95Ms ?? 0) - (a.p95Ms ?? 0))[0]!;
  const best = [...results.steps].sort((a, b) => (a.p95Ms ?? 0) - (b.p95Ms ?? 0))[0]!;
  const t = plan.thresholds?.p95Ms;
  return [
    `## Summary`,
    ``,
    `The target handled **${results.totals.requests.toLocaleString("en-US")} requests** at an average of ${results.totals.rps} rps with an overall error rate of ${(results.totals.errorRate * 100).toFixed(2)}%.`,
    ``,
    `## What stood out`,
    ``,
    `- **Slowest endpoint: \`${worst.label}\`.** Its p95 was ${worst.p95Ms} ms and its p99 was ${worst.p99Ms} ms${t && worst.p95Ms && worst.p95Ms > t ? `, well above the ${t} ms threshold` : ""}. ${worst.errors} of its requests failed.`,
    `- The healthiest endpoint was \`${best.label}\` with a p95 of ${best.p95Ms} ms.`,
    ``,
    `## Suggestions`,
    ``,
    `1. Investigate \`${worst.label}\`: check for unindexed queries or work that could be cached or made asynchronous.`,
    `2. Re-run after a fix with the same plan to compare.`,
  ].join("\n");
}

// ---- the mock ----

export function createMockApi(opts: MockOptions = {}): Api {
  const now = opts.now ?? (() => Date.now());
  const [latMin, latMax] = opts.latencyMs ?? [150, 400];
  const targets = new Map<string, TargetDto>();
  const tests = new Map<string, TestRec>();
  const runs = new Map<string, RunRec>();
  let counter = 0;
  const newId = (p: string) => `${p}_${(++counter).toString(36).padStart(4, "0")}${Math.random().toString(36).slice(2, 6)}`;

  const delay = () => {
    const ms = latMax > 0 ? latMin + Math.random() * (latMax - latMin) : 0;
    return ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve();
  };
  const fail = (status: number, error: string, details?: string[]): never => {
    throw new ApiRequestError(status, { error, details });
  };

  function resolveTest(t: TestRec): TestRec {
    if (!t.resolved && now() >= t.planAt) {
      t.resolved = true;
      t.updatedAt = t.planAt;
      if (t.willFail) {
        t.status = "plan_failed";
        t.planError = "The planner could not produce a valid plan after 2 attempts: the OpenAPI document was unreachable.";
      } else {
        t.status = "plan_ready";
        t.plan = draftPlan(targets.get(t.targetId)!.kind, t.goal);
        t.planSource = "ai";
      }
    }
    return t;
  }

  function runStatus(r: RunRec): RunStatus {
    if (r.fixed) return r.fixed.status;
    const el = now() - r.createdAt;
    if (el < RUN_TIMELINE.queued) return "queued";
    if (el < RUN_TIMELINE.running) return "running";
    if (el < RUN_TIMELINE.merging) return "merging";
    if (el < RUN_TIMELINE.reporting) return "reporting";
    return "completed";
  }

  function runSummary(r: RunRec): RunSummaryDto {
    const status = runStatus(r);
    const fixedDone = r.fixed && (status === "completed" || status === "failed");
    return {
      id: r.id,
      testId: r.testId,
      status,
      createdAt: iso(r.createdAt),
      startedAt: r.fixed ? iso(r.createdAt + 1500) : now() - r.createdAt >= RUN_TIMELINE.queued ? iso(r.createdAt + RUN_TIMELINE.queued) : null,
      finishedAt: fixedDone ? iso(r.createdAt + 20000) : status === "completed" ? iso(r.createdAt + RUN_TIMELINE.reporting) : null,
      error: r.fixed?.error ?? null,
    };
  }

  function testSummary(t: TestRec): TestSummaryDto {
    resolveTest(t);
    return {
      id: t.id,
      targetId: t.targetId,
      targetName: targets.get(t.targetId)!.name,
      goal: t.goal,
      status: t.status,
      createdAt: iso(t.createdAt),
      updatedAt: iso(t.updatedAt),
    };
  }

  function testDetail(t: TestRec): TestDetailDto {
    const runList = [...runs.values()].filter((r) => r.testId === t.id).sort((a, b) => b.createdAt - a.createdAt).map(runSummary);
    return { ...testSummary(t), target: targets.get(t.targetId)!, plan: t.plan, planSource: t.planSource, planError: t.planError, runs: runList };
  }

  const getTestRec = (id: string) => tests.get(id) ?? fail(404, "Test not found");
  const getRunRec = (id: string) => runs.get(id) ?? fail(404, "Run not found");
  const hasActiveRun = (pred: (r: RunRec) => boolean = () => true) =>
    [...runs.values()].some((r) => pred(r) && ACTIVE_RUN_STATUSES.includes(runStatus(r)));

  if (opts.seed !== false) seed();

  function seed() {
    const t0 = now();
    const min = 60_000;
    const rest: TargetDto = { id: "tgt_demo_shop", name: "Demo shop API", kind: "rest", baseUrl: "https://shop.demo.example.com/api", specUrl: "https://shop.demo.example.com/api/openapi.json", createdAt: iso(t0 - 3 * 24 * 60 * min) };
    const mcp: TargetDto = { id: "tgt_demo_mcp", name: "Demo MCP server", kind: "mcp", baseUrl: "https://mcp.demo.example.com/mcp", specUrl: null, createdAt: iso(t0 - 2 * 24 * 60 * min) };
    targets.set(rest.id, rest);
    targets.set(mcp.id, mcp);
    const mk = (p: Partial<TestRec> & Pick<TestRec, "id" | "targetId" | "goal" | "status">, ageMin: number): TestRec => {
      const rec: TestRec = { createdAt: t0 - ageMin * min, updatedAt: t0 - ageMin * min, planAt: 0, willFail: false, resolved: true, plan: null, planSource: null, planError: null, ...p };
      tests.set(rec.id, rec);
      return rec;
    };
    const shopPlan = draftPlan("rest", "Can the shop hold 100 rps for 2 min?");
    const mcpPlan = draftPlan("mcp", "Hit the MCP tools at 20 rps for 1 min");
    mk({ id: "tst_done", targetId: rest.id, goal: "Can the shop hold 100 rps for 2 minutes without errors?", status: "plan_ready", plan: shopPlan, planSource: "ai" }, 180);
    mk({ id: "tst_ready", targetId: rest.id, goal: "Ramp the product catalog to 50 rps for 1 minute", status: "plan_ready", plan: draftPlan("rest", "Ramp the product catalog to 50 rps for 1 minute"), planSource: "user" }, 60);
    mk({ id: "tst_failed_plan", targetId: mcp.id, goal: "Stress the MCP search tool at 300 rps", status: "plan_failed", planError: "The planner could not produce a valid plan after 2 attempts: tools/list returned no tools.", }, 40);
    mk({ id: "tst_failed_run", targetId: mcp.id, goal: "Hit the MCP tools at 20 rps for 1 minute", status: "plan_ready", plan: mcpPlan, planSource: "ai" }, 120);
    mk({ id: "tst_planning", targetId: rest.id, goal: "Check checkout latency at 30 rps for 5 minutes", status: "planning", resolved: false, planAt: t0 + PLANNING_MS * 20 }, 1);
    const done: RunRec = { id: "run_done", testId: "tst_done", plan: shopPlan, createdAt: t0 - 170 * min, fixed: { status: "completed", error: null } };
    const bad: RunRec = { id: "run_failed", testId: "tst_failed_run", plan: mcpPlan, createdAt: t0 - 100 * min, fixed: { status: "failed", error: "Shard 0 exited with code 99: threshold crossed or target unreachable (connection refused)." } };
    runs.set(done.id, done);
    runs.set(bad.id, bad);
  }

  return {
    async listTargets() {
      await delay();
      return { targets: [...targets.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
    },
    async createTarget(body: CreateTargetBody) {
      await delay();
      const v = validateCreateTarget(body);
      if (!v.ok) return fail(400, "Invalid target", v.errors);
      const t: TargetDto = { id: newId("tgt"), ...v.value, createdAt: iso(now()) };
      targets.set(t.id, t);
      return t;
    },
    async getTarget(id) {
      await delay();
      return targets.get(id) ?? fail(404, "Target not found");
    },
    async deleteTarget(id) {
      await delay();
      if (!targets.has(id)) return fail(404, "Target not found");
      const testIds = new Set([...tests.values()].filter((t) => t.targetId === id).map((t) => t.id));
      if (hasActiveRun((r) => testIds.has(r.testId))) return fail(409, "A run on this target is still active. Wait for it to finish first.");
      for (const [rid, r] of runs) if (testIds.has(r.testId)) runs.delete(rid);
      for (const tid of testIds) tests.delete(tid);
      targets.delete(id);
    },
    async deleteTest(id) {
      await delay();
      if (!tests.has(id)) return fail(404, "Test not found");
      if (hasActiveRun((r) => r.testId === id)) return fail(409, "A run of this test is in progress; wait for it to finish");
      for (const [rid, r] of runs) if (r.testId === id) runs.delete(rid);
      tests.delete(id);
    },
    async listTests() {
      await delay();
      return { tests: [...tests.values()].sort((a, b) => b.createdAt - a.createdAt).map(testSummary) };
    },
    async createTest(body: CreateTestBody) {
      await delay();
      const b = (body ?? {}) as Partial<CreateTestBody>;
      const g = validateGoal(b.goal);
      const errors = g.ok ? [] : g.errors;
      if (typeof b.targetId !== "string" || !b.targetId) errors.push("targetId: required");
      if (typeof b.turnstileToken !== "string" || !b.turnstileToken) errors.push("turnstileToken: required");
      if (errors.length || !g.ok) return fail(400, "Invalid test", errors);
      if (!targets.has(b.targetId!)) return fail(404, "Target not found");
      const t0 = now();
      const rec: TestRec = {
        id: newId("tst"), targetId: b.targetId!, goal: g.value, createdAt: t0, updatedAt: t0, planAt: t0 + PLANNING_MS,
        willFail: /\bfail/i.test(g.value), resolved: false, status: "planning", plan: null, planSource: null, planError: null,
      };
      tests.set(rec.id, rec);
      return testSummary(rec);
    },
    async getTest(id) {
      await delay();
      return testDetail(getTestRec(id));
    },
    async updatePlan(testId, plan) {
      await delay();
      const t = resolveTest(getTestRec(testId));
      if (t.status === "planning") return fail(409, "The AI is still drafting a plan. Try again when it finishes.");
      const v = validatePlan(plan, { targetKind: targets.get(t.targetId)!.kind });
      if (!v.ok) return fail(400, "Invalid plan", v.errors);
      t.plan = v.plan;
      t.planSource = "user";
      t.planError = null;
      t.status = "plan_ready";
      t.updatedAt = now();
      return testDetail(t);
    },
    async createRun(testId, body?: CreateRunBody) {
      await delay();
      const t = resolveTest(getTestRec(testId));
      if (hasActiveRun()) return fail(409, "You already have a run in progress. Wait for it to finish before starting another.");
      if (!t.plan) return fail(409, "This test has no plan yet.");
      if (planNeedsToken(t.plan)) {
        const e = checkAuthToken(body?.authToken);
        if (e) return fail(400, e); // the token itself is never kept
      }
      const r: RunRec = { id: newId("run"), testId, plan: structuredClone(t.plan), createdAt: now() };
      runs.set(r.id, r);
      t.updatedAt = now();
      return runSummary(r);
    },
    async getRun(id) {
      await delay();
      const r = getRunRec(id);
      const sum = runSummary(r);
      if (sum.status !== "completed") return { ...sum, plan: r.plan, totals: null, reportMd: null, reportError: null };
      const results = simulateResults(r.id, r.plan, sum.status);
      return { ...sum, plan: r.plan, totals: results.totals, reportMd: reportFor(r.plan, results), reportError: null } satisfies RunDetailDto;
    },
    async getRunResults(id) {
      await delay();
      const r = getRunRec(id);
      const status = runStatus(r);
      if (status !== "completed") return fail(404, "Results are not available until the run has completed and merged.");
      return simulateResults(r.id, r.plan, status);
    },
  };
}

