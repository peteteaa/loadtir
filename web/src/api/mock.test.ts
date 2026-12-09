import { describe, expect, it } from "vitest";
import { isOverflow } from "@lt/shared/histogram";
import { validatePlan } from "@lt/shared/plan";
import { ApiRequestError } from "./errors";
import { PLANNING_MS, RUN_TIMELINE, createMockApi } from "./mock";
import { starterPlan } from "./plans";

function setup() {
  let t = 1_700_000_000_000;
  const api = createMockApi({ now: () => t, latencyMs: [0, 0] });
  return { api, advance: (ms: number) => void (t += ms) };
}

async function rejects(p: Promise<unknown>): Promise<ApiRequestError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiRequestError);
    return e as ApiRequestError;
  }
  throw new Error("expected rejection");
}

const validTarget = { name: "My API", kind: "rest" as const, baseUrl: "https://api.example.com/v1/", specUrl: "https://api.example.com/openapi.json" };

describe("seed", () => {
  it("has 2 targets, tests in each status, a completed and a failed run", async () => {
    const { api } = setup();
    const { targets } = await api.listTargets();
    expect(targets.map((t) => t.kind).sort()).toEqual(["mcp", "rest"]);
    const { tests } = await api.listTests();
    expect(new Set(tests.map((t) => t.status))).toEqual(new Set(["planning", "plan_ready", "plan_failed"]));
    expect((await api.getRun("run_done")).status).toBe("completed");
    expect((await api.getRun("run_failed")).status).toBe("failed");
  });
});

describe("targets", () => {
  it("rejects invalid bodies with 400 and details", async () => {
    const { api } = setup();
    const e = await rejects(api.createTarget({ ...validTarget, baseUrl: "http://localhost:3000" }));
    expect(e.status).toBe(400);
    expect(e.details.join(" ")).toMatch(/baseUrl/);
  });
  it("REST spec URL is optional (blank means auto-discover) but still checked when given", async () => {
    const { api } = setup();
    const { specUrl: _omit, ...noSpec } = validTarget;
    for (const body of [noSpec, { ...validTarget, specUrl: null }, { ...validTarget, specUrl: "" }, { ...validTarget, specUrl: "   " }]) {
      expect((await api.createTarget(body)).specUrl).toBeNull();
    }
    const e = await rejects(api.createTarget({ ...validTarget, specUrl: "http://10.0.0.1/openapi.json" }));
    expect(e.details.join(" ")).toMatch(/specUrl/);
    expect((await rejects(api.createTarget({ ...validTarget, specUrl: "not a url" }))).details.join(" ")).toMatch(/specUrl/);
  });
  it("creates, normalizes and 404s unknown ids", async () => {
    const { api } = setup();
    const t = await api.createTarget(validTarget);
    expect(t.baseUrl).toBe("https://api.example.com/v1");
    expect((await api.getTarget(t.id)).id).toBe(t.id);
    expect((await rejects(api.getTarget("nope"))).status).toBe(404);
    expect((await rejects(api.deleteTarget("nope"))).status).toBe(404);
    await api.deleteTarget(t.id);
    expect((await rejects(api.getTarget(t.id))).status).toBe(404);
  });
});

describe("tests and plans", () => {
  it("validates the goal", async () => {
    const { api } = setup();
    const e = await rejects(api.createTest({ targetId: "tgt_demo_shop", goal: "  ", turnstileToken: "x" }));
    expect(e.status).toBe(400);
    expect((await rejects(api.createTest({ targetId: "missing", goal: "go", turnstileToken: "x" }))).status).toBe(404);
  });

  it("plans for ~3s, then becomes plan_ready with an AI plan that validates", async () => {
    const { api, advance } = setup();
    const t = await api.createTest({ targetId: "tgt_demo_shop", goal: "100 rps for 2 min", turnstileToken: "x" });
    expect(t.status).toBe("planning");
    advance(PLANNING_MS - 1);
    expect((await api.getTest(t.id)).status).toBe("planning");
    advance(1);
    const d = await api.getTest(t.id);
    expect(d.status).toBe("plan_ready");
    expect(d.planSource).toBe("ai");
    expect(validatePlan(d.plan, { targetKind: "rest" }).ok).toBe(true);
  });

  it("fails planning when the goal contains 'fail'", async () => {
    const { api, advance } = setup();
    const t = await api.createTest({ targetId: "tgt_demo_shop", goal: "please fail", turnstileToken: "x" });
    advance(PLANNING_MS);
    const d = await api.getTest(t.id);
    expect(d.status).toBe("plan_failed");
    expect(d.planError).toBeTruthy();
    expect(d.plan).toBeNull();
  });

  it("PUT plan: 409 while planning, 400 with details when invalid, 404 unknown, ok when valid", async () => {
    const { api, advance } = setup();
    const t = await api.createTest({ targetId: "tgt_demo_shop", goal: "go", turnstileToken: "x" });
    expect((await rejects(api.updatePlan(t.id, starterPlan("rest")))).status).toBe(409);
    advance(PLANNING_MS);
    const bad = await rejects(api.updatePlan(t.id, { version: 1 }));
    expect(bad.status).toBe(400);
    expect(bad.details.length).toBeGreaterThan(0);
    const wrongKind = await rejects(api.updatePlan(t.id, starterPlan("mcp")));
    expect(wrongKind.details.join(" ")).toMatch(/targetKind/);
    expect((await rejects(api.updatePlan("nope", starterPlan("rest")))).status).toBe(404);
    const ok = await api.updatePlan(t.id, starterPlan("rest"));
    expect(ok.planSource).toBe("user");
  });

  it("accepts rateScope, rejects a perStep total over the cap, and simulates equal per-step results", async () => {
    const { api, advance } = setup();
    advance(PLANNING_MS);
    const base = (await api.getTest("tst_ready")).plan!;
    const perStep = { ...base, load: { ...base.load, maxVUs: 100, rateScope: "perStep" as const } };
    const ok = await api.updatePlan("tst_ready", perStep);
    expect(ok.plan?.load.rateScope).toBe("perStep");
    const run = await api.createRun("tst_ready");
    advance(RUN_TIMELINE.reporting);
    const res = await api.getRunResults(run.id);
    const counts = res.steps.map((s) => s.requests);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    const over = { ...perStep, load: { ...perStep.load, startRps: 0, stages: [{ durationSec: 10, targetRps: 400 }] } };
    const e = await rejects(api.updatePlan("tst_ready", over));
    expect(e.status).toBe(400);
    expect(e.details.join(" ")).toMatch(/rps limit/);
  });

  it("lets a failed plan be fixed by hand", async () => {
    const { api } = setup();
    const ok = await api.updatePlan("tst_failed_plan", starterPlan("mcp"));
    expect(ok.status).toBe("plan_ready");
    expect(ok.planError).toBeNull();
  });
});

describe("runs", () => {
  it("progresses queued -> running -> merging -> reporting -> completed", async () => {
    const { api, advance } = setup();
    const run = await api.createRun("tst_ready");
    expect(run.status).toBe("queued");
    const seen: string[] = [];
    let at = 0;
    for (const to of [RUN_TIMELINE.queued, RUN_TIMELINE.running, RUN_TIMELINE.merging, RUN_TIMELINE.reporting]) {
      advance(to - at);
      at = to;
      seen.push((await api.getRun(run.id)).status);
    }
    expect(seen).toEqual(["running", "merging", "reporting", "completed"]);
  });

  it("returns 404 for results until completed, then realistic ones", async () => {
    const { api, advance } = setup();
    const run = await api.createRun("tst_ready");
    expect((await rejects(api.getRunResults(run.id))).status).toBe(404);
    advance(RUN_TIMELINE.reporting);
    const res = await api.getRunResults(run.id);
    expect(res.steps.length).toBeGreaterThanOrEqual(3);
    expect(res.bucketBoundsMs).toHaveLength(18);
    for (const s of res.steps) {
      expect(s.buckets).toHaveLength(19);
      expect(s.buckets.reduce((a, b) => a + b, 0)).toBe(s.requests);
    }
    const fast = res.steps[0]!;
    const slow = res.steps[res.steps.length - 1]!;
    expect(fast.p95Ms!).toBeGreaterThan(50);
    expect(fast.p95Ms!).toBeLessThan(120);
    expect(slow.p95Ms!).toBeGreaterThan(1500);
    expect(slow.p95Ms!).toBeLessThan(2600);
    expect(isOverflow(slow.p99Ms) || slow.buckets[18]! > 0).toBe(true);
    const detail = await api.getRun(run.id);
    expect(detail.reportMd).toContain(slow.label);
    expect(detail.totals?.requests).toBe(res.totals.requests);
  });

  it("409 on a second active run, ok again after the first finishes", async () => {
    const { api, advance } = setup();
    await api.createRun("tst_ready");
    const e = await rejects(api.createRun("tst_done"));
    expect(e.status).toBe(409);
    advance(RUN_TIMELINE.reporting);
    await api.createRun("tst_done");
  });

  it("409 when the test has no plan, 404 for unknown ids", async () => {
    const { api } = setup();
    expect((await rejects(api.createRun("tst_failed_plan"))).status).toBe(409);
    expect((await rejects(api.createRun("nope"))).status).toBe(404);
    expect((await rejects(api.getRun("nope"))).status).toBe(404);
    expect((await rejects(api.getRunResults("nope"))).status).toBe(404);
    expect((await rejects(api.getTest("nope"))).status).toBe(404);
  });

  it("DELETE test: 404 unknown, 409 while a run is active, then removes the test and its runs", async () => {
    const { api, advance } = setup();
    expect((await rejects(api.deleteTest("nope"))).status).toBe(404);
    const run = await api.createRun("tst_ready");
    const e = await rejects(api.deleteTest("tst_ready"));
    expect(e.status).toBe(409);
    expect(e.message).toBe("A run of this test is in progress; wait for it to finish");
    advance(RUN_TIMELINE.reporting);
    await api.deleteTest("tst_ready");
    expect((await rejects(api.getTest("tst_ready"))).status).toBe(404);
    expect((await rejects(api.getRun(run.id))).status).toBe(404);
    expect((await api.listTests()).tests.some((t) => t.id === "tst_ready")).toBe(false);
  });

  it("DELETE target is 409 while a run is active", async () => {
    const { api, advance } = setup();
    await api.createRun("tst_ready");
    expect((await rejects(api.deleteTarget("tgt_demo_shop"))).status).toBe(409);
    advance(RUN_TIMELINE.reporting);
    await api.deleteTarget("tgt_demo_shop");
  });
});

describe("run-time auth token", () => {
  async function tokenTest() {
    const ctx = setup();
    const plan = structuredClone(starterPlan("rest")) as any;
    const step = plan.steps.find((x: any) => x.kind === "http");
    step.headers = { Authorization: "Bearer {{token}}" };
    await ctx.api.updatePlan("tst_ready", plan);
    return ctx;
  }
  it("rejects a token plan without a token (400)", async () => {
    const { api } = await tokenTest();
    const e = await rejects(api.createRun("tst_ready"));
    expect(e.status).toBe(400);
    expect(e.message).toMatch(/authToken: required/);
    expect((await rejects(api.createRun("tst_ready", { authToken: "  " }))).status).toBe(400);
  });
  it("accepts a token plan with a token and does not keep it", async () => {
    const { api } = await tokenTest();
    const run = await api.createRun("tst_ready", { authToken: "s3cret-token" });
    expect(JSON.stringify(await api.getRun(run.id))).not.toContain("s3cret-token");
  });
  it("leaves plans without {{token}} unchanged", async () => {
    const { api } = setup();
    expect((await api.createRun("tst_ready")).status).toBe("queued");
  });
});
