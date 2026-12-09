import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Caller, MergeResult } from "../contracts";
import { BUCKET_COUNT, mergeShards, stepStats, type ShardSummary } from "../histogram";
import { CAPS, stepLabel, type Plan } from "../plan";
import { startTestDb, type TestDb } from "./testing";
import { createTarget, deleteTarget, getTarget, listTargets } from "./targets";
import { deleteTest, getTest, insertTest, listTests, markPlanFailed, savePlan, updatePlan } from "./tests";
import {
  completeRun,
  createRun,
  failRun,
  getRun,
  getRunForRender,
  getRunResults,
  saveResults,
  setRunStatus,
} from "./runs";

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
}, 120_000);
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await db.reset();
});

const alice: Caller = { sub: "alice-sub", email: "alice@example.com" };
const bob: Caller = { sub: "bob-sub", email: "bob@example.com" };
const NO_SUCH_ID = "00000000-0000-4000-8000-000000000000";

function restPlan(overrides: Partial<Plan> = {}): Plan {
  return {
    version: 1,
    title: "Checkout at 50 rps",
    targetKind: "rest",
    load: { startRps: 5, stages: [{ durationSec: 30, targetRps: 50 }, { durationSec: 60, targetRps: 50 }], maxVUs: 40 },
    shards: 2,
    steps: [
      { id: "list_products", kind: "http", method: "GET", path: "/products", weight: 3 },
      { id: "checkout", kind: "http", method: "POST", path: "/checkout", body: { cart: [1, 2] }, weight: 1 },
    ],
    ...overrides,
  };
}

const restTarget = { name: "Shop", kind: "rest" as const, baseUrl: "https://shop.example.com/api", specUrl: "https://shop.example.com/openapi.json" };

async function readyTest(caller: Caller = alice) {
  const target = await createTarget(db.pool, caller, restTarget);
  const { test } = await insertTest(db.pool, caller, target.id, "Can checkout hold 50 rps?");
  expect(await savePlan(db.pool, test.id, restPlan(), "discovery/x.json")).toBe(true);
  return { target, testId: test.id };
}

/** Two shards' worth of summaries for restPlan(), merged the way the merge Lambda will. */
function mergedResults(plan: Plan): { counts: ReturnType<typeof mergeShards>; merge: MergeResult } {
  const shard = (i: number, slow: number): ShardSummary => {
    const fast = new Array<number>(BUCKET_COUNT).fill(0);
    fast[3] = 100; // 25..50 ms
    const slowB = new Array<number>(BUCKET_COUNT).fill(0);
    slowB[13] = slow; // 1000..1500 ms
    slowB[18] = 2; // > 10 s
    return {
      version: 1,
      shard: i,
      testRunDurationMs: 90_000,
      steps: { list_products: { errors: 1, buckets: fast }, checkout: { errors: 3, buckets: slowB } },
      k6: { iterations: 0, droppedIterations: 0, vusMax: 20 },
    };
  };
  const counts = mergeShards([shard(0, 30), shard(1, 28)]);
  const steps = plan.steps.map((s) => ({ stepId: s.id, label: stepLabel(s), ...stepStats(counts[s.id]!, 90) }));
  const requests = steps.reduce((a, s) => a + s.requests, 0);
  const errors = steps.reduce((a, s) => a + s.errors, 0);
  return {
    counts,
    merge: { steps, totals: { requests, errors, errorRate: errors / requests, rps: requests / 90 }, missingShards: [] },
  };
}

describe("targets", () => {
  it("creates, lists and gets only the caller's own targets", async () => {
    const a = await createTarget(db.pool, alice, restTarget);
    await createTarget(db.pool, bob, { ...restTarget, name: "Bob's" });
    expect(a).toMatchObject({ name: "Shop", kind: "rest", baseUrl: "https://shop.example.com/api" });
    expect(new Date(a.createdAt).toString()).not.toBe("Invalid Date");
    expect((await listTargets(db.pool, alice)).map((t) => t.name)).toEqual(["Shop"]);
    await expect(getTarget(db.pool, bob, a.id)).rejects.toMatchObject({ status: 404 });
    await expect(getTarget(db.pool, alice, "not-a-uuid")).rejects.toMatchObject({ status: 404 });
    await expect(deleteTarget(db.pool, bob, a.id)).rejects.toMatchObject({ status: 404 });
  });

  it(`caps targets at ${CAPS.maxTargetsPerUser} per user`, async () => {
    for (let i = 0; i < CAPS.maxTargetsPerUser; i++) await createTarget(db.pool, alice, { ...restTarget, name: `t${i}` });
    await expect(createTarget(db.pool, alice, restTarget)).rejects.toMatchObject({ status: 429 });
    await expect(createTarget(db.pool, bob, restTarget)).resolves.toBeTruthy();
  });

  it("refuses to delete a target with an active run, then deletes it with its tests and runs", async () => {
    const { target, testId } = await readyTest();
    const { run } = await createRun(db.pool, alice, testId);
    await expect(deleteTarget(db.pool, alice, target.id)).rejects.toMatchObject({ status: 409 });
    await failRun(db.pool, run.id, "stopped");
    await deleteTarget(db.pool, alice, target.id);
    const { rows } = await db.pool.query("select (select count(*) from tests)::int8 t, (select count(*) from runs)::int8 r");
    expect(rows[0]).toEqual({ t: 0, r: 0 });
  });
});

describe("tests", () => {
  it("deleteTest: removes the test and its runs; 404 for others' and bad ids; 409 with an active run", async () => {
    const { testId } = await readyTest();
    await expect(deleteTest(db.pool, bob, testId)).rejects.toMatchObject({ status: 404 });
    await expect(deleteTest(db.pool, alice, "not-a-uuid")).rejects.toMatchObject({ status: 404 });
    await expect(deleteTest(db.pool, alice, NO_SUCH_ID)).rejects.toMatchObject({ status: 404 });
    const { run } = await createRun(db.pool, alice, testId);
    await expect(deleteTest(db.pool, alice, testId)).rejects.toMatchObject({ status: 409 });
    await failRun(db.pool, run.id, "stopped");
    await deleteTest(db.pool, alice, testId);
    const { rows } = await db.pool.query("select (select count(*) from tests)::int8 t, (select count(*) from runs)::int8 r");
    expect(rows[0]).toEqual({ t: 0, r: 0 });
    expect((await listTargets(db.pool, alice)).length).toBe(1);
  });

  it("deleteTest: a planning test is deletable and late save-plan / mark-plan-failed no-op", async () => {
    const target = await createTarget(db.pool, alice, restTarget);
    const { test } = await insertTest(db.pool, alice, target.id, "goal");
    await deleteTest(db.pool, alice, test.id);
    expect(await savePlan(db.pool, test.id, restPlan(), null)).toBe(false);
    expect(await markPlanFailed(db.pool, test.id, "late")).toBe(false);
  });

  it("inserts in planning and returns the planning input built from the stored target", async () => {
    const target = await createTarget(db.pool, alice, restTarget);
    const { test, planning } = await insertTest(db.pool, alice, target.id, "goal");
    expect(test).toMatchObject({ status: "planning", targetName: "Shop", goal: "goal" });
    expect(planning).toEqual({
      testId: test.id,
      goal: "goal",
      target: { id: target.id, kind: "rest", baseUrl: restTarget.baseUrl, specUrl: restTarget.specUrl },
    });
    await expect(insertTest(db.pool, bob, target.id, "goal")).rejects.toMatchObject({ status: 404 });
    expect(await listTests(db.pool, bob)).toEqual([]);
    await expect(getTest(db.pool, bob, test.id)).rejects.toMatchObject({ status: 404 });
  });

  it(`caps tests at ${CAPS.maxTestsPerUserPerDay} per user per day`, async () => {
    const target = await createTarget(db.pool, alice, restTarget);
    for (let i = 0; i < CAPS.maxTestsPerUserPerDay; i++) await insertTest(db.pool, alice, target.id, `g${i}`);
    await expect(insertTest(db.pool, alice, target.id, "one more")).rejects.toMatchObject({ status: 429 });
    // Older than 24 hours no longer counts.
    await db.pool.query("update tests set created_at = now() - interval '25 hours'");
    await expect(insertTest(db.pool, alice, target.id, "next day")).resolves.toBeTruthy();
  });

  it("blocks edits while planning, validates edits, and lets a hand-written plan recover a failed one", async () => {
    const target = await createTarget(db.pool, alice, restTarget);
    const { test } = await insertTest(db.pool, alice, target.id, "goal");
    await expect(updatePlan(db.pool, alice, test.id, restPlan())).rejects.toMatchObject({ status: 409 });

    expect(await markPlanFailed(db.pool, test.id, "Gemini timed out")).toBe(true);
    expect(await getTest(db.pool, alice, test.id)).toMatchObject({ status: "plan_failed", planError: "Gemini timed out" });

    const bad = restPlan({ load: { startRps: 0, stages: [{ durationSec: 601, targetRps: 9000 }], maxVUs: 1 } });
    const err = await updatePlan(db.pool, alice, test.id, bad).catch((e) => e);
    expect(err).toMatchObject({ status: 400 });
    expect(err.details.length).toBeGreaterThan(0);
    await expect(updatePlan(db.pool, alice, test.id, restPlan({ targetKind: "mcp" }))).rejects.toMatchObject({ status: 400 });
    await expect(updatePlan(db.pool, bob, test.id, restPlan())).rejects.toMatchObject({ status: 404 });

    const saved = await updatePlan(db.pool, alice, test.id, restPlan({ title: "Mine" }));
    expect(saved).toMatchObject({ status: "plan_ready", planSource: "user", planError: null });
    expect(saved.plan?.title).toBe("Mine");
  });

  it("never lets a late AI result overwrite the user's plan", async () => {
    const target = await createTarget(db.pool, alice, restTarget);
    const { test } = await insertTest(db.pool, alice, target.id, "goal");
    await markPlanFailed(db.pool, test.id, "first attempt failed");
    await updatePlan(db.pool, alice, test.id, restPlan({ title: "Mine" }));
    expect(await savePlan(db.pool, test.id, restPlan({ title: "AI" }), null)).toBe(false);
    expect(await markPlanFailed(db.pool, test.id, "late failure")).toBe(false);
    expect((await getTest(db.pool, alice, test.id)).plan?.title).toBe("Mine");
  });

  it("refuses to save an invalid AI plan", async () => {
    const target = await createTarget(db.pool, alice, restTarget);
    const { test } = await insertTest(db.pool, alice, target.id, "goal");
    await expect(savePlan(db.pool, test.id, restPlan({ shards: 9 }), null)).rejects.toThrow(/invalid plan/);
  });
});

describe("runs: creation and caps", () => {
  it("needs a ready plan, and only the owner can start a run", async () => {
    const target = await createTarget(db.pool, alice, restTarget);
    const { test } = await insertTest(db.pool, alice, target.id, "goal");
    await expect(createRun(db.pool, alice, test.id)).rejects.toMatchObject({ status: 409 });
    await savePlan(db.pool, test.id, restPlan(), null);
    await expect(createRun(db.pool, bob, test.id)).rejects.toMatchObject({ status: 404 });
    const { run, input } = await createRun(db.pool, alice, test.id);
    expect(run.status).toBe("queued");
    expect(input).toEqual({ runId: run.id });
  });

  it("rejects a run of a plan that uses {{token}} unless a token is being supplied, before inserting", async () => {
    const target = await createTarget(db.pool, alice, restTarget);
    const { test } = await insertTest(db.pool, alice, target.id, "goal");
    const plan = restPlan({
      steps: [{ id: "me", kind: "http", method: "GET", path: "/me", headers: { Authorization: "Bearer {{token}}" }, weight: 1 }],
      auth: { instructions: "Paste a bearer token." },
    });
    await savePlan(db.pool, test.id, plan, null);
    await expect(createRun(db.pool, alice, test.id)).rejects.toMatchObject({
      status: 400,
      message: "authToken: required, because this plan uses {{token}}",
    });
    await expect(createRun(db.pool, alice, test.id, { hasAuthToken: false })).rejects.toMatchObject({ status: 400 });
    expect((await db.pool.query("select count(*)::int as n from runs")).rows[0].n).toBe(0);
    const { run } = await createRun(db.pool, alice, test.id, { hasAuthToken: true });
    expect(run.status).toBe("queued");
  });

  it("allows one active run per user", async () => {
    const { testId } = await readyTest();
    const { run } = await createRun(db.pool, alice, testId);
    await expect(createRun(db.pool, alice, testId)).rejects.toMatchObject({ status: 409 });
    const bobs = await readyTest(bob);
    await expect(createRun(db.pool, bob, bobs.testId)).resolves.toBeTruthy();
    await failRun(db.pool, run.id, "done");
    await expect(createRun(db.pool, alice, testId)).resolves.toBeTruthy();
  });

  it("creates exactly one run when the same user approves five times at once", async () => {
    const { testId } = await readyTest();
    // Open the pool's connections first; otherwise connection setup staggers the requests so
    // much that they run one after another and the race never happens.
    const warm = await Promise.all(Array.from({ length: 4 }, () => db.pool.connect()));
    warm.forEach((c) => c.release());
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => createRun(db.pool, alice, testId)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((r) => r.status === "rejected")) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    }
    const { rows } = await db.pool.query("select count(*)::int8 n from runs");
    expect(rows[0].n).toBe(1);
  });

  it(`caps runs at ${CAPS.maxRunsPerUserPerDay} per user per day`, async () => {
    const { testId } = await readyTest();
    await db.pool.query(
      `insert into runs (test_id, owner_sub, plan, status)
       select $1, $2, '{}'::jsonb, 'completed' from generate_series(1, $3)`,
      [testId, alice.sub, CAPS.maxRunsPerUserPerDay],
    );
    await expect(createRun(db.pool, alice, testId)).rejects.toMatchObject({ status: 429 });
    await db.pool.query("update runs set created_at = now() - interval '25 hours'");
    await expect(createRun(db.pool, alice, testId)).resolves.toBeTruthy();
  });

  it("snapshots the plan, so editing the test afterwards doesn't change the run", async () => {
    const { testId } = await readyTest();
    const { run } = await createRun(db.pool, alice, testId);
    await updatePlan(db.pool, alice, testId, restPlan({ title: "Edited later" }));
    expect((await getRun(db.pool, alice, run.id)).plan.title).toBe("Checkout at 50 rps");
    await expect(getRun(db.pool, bob, run.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("runs: state machine lifecycle", () => {
  it("goes queued → running → merging → reporting → completed, with retries as no-ops", async () => {
    const { testId } = await readyTest();
    const { run } = await createRun(db.pool, alice, testId);

    const render = await getRunForRender(db.pool, run.id);
    expect(render).toMatchObject({ status: "queued", goal: expect.any(String), target: { kind: "rest", baseUrl: restTarget.baseUrl } });

    await setRunStatus(db.pool, run.id, "running");
    const started = (await getRun(db.pool, alice, run.id)).startedAt;
    expect(started).not.toBeNull();
    await setRunStatus(db.pool, run.id, "running"); // retried render-script
    expect((await getRun(db.pool, alice, run.id)).startedAt).toBe(started);

    await expect(getRunResults(db.pool, alice, run.id)).rejects.toMatchObject({ status: 404 });

    await setRunStatus(db.pool, run.id, "merging");
    await expect(setRunStatus(db.pool, run.id, "running")).rejects.toThrow(/can't move/);

    const { counts, merge } = mergedResults(restPlan());
    await saveResults(db.pool, run.id, counts, merge);
    await saveResults(db.pool, run.id, counts, merge); // retried merge replaces, doesn't duplicate
    expect((await getRun(db.pool, alice, run.id)).status).toBe("reporting");

    await completeRun(db.pool, run.id, { reportMd: "# Report\n/checkout is slow" });
    const done = await getRun(db.pool, alice, run.id);
    expect(done).toMatchObject({ status: "completed", reportMd: "# Report\n/checkout is slow", reportError: null });
    expect(done.finishedAt).not.toBeNull();
    expect(done.totals).toEqual(merge.totals);

    const results = await getRunResults(db.pool, alice, run.id);
    expect(results.steps.map((s) => s.stepId)).toEqual(["list_products", "checkout"]); // plan order
    expect(results.bucketBoundsMs).toHaveLength(BUCKET_COUNT - 1);
    expect(results.durationSec).toBe(90);
    const checkout = results.steps[1]!;
    expect(checkout.buckets).toEqual(counts.checkout!.buckets);
    expect(checkout).toMatchObject({ requests: 62, errors: 6, label: "POST /checkout" });
    expect(checkout.p50Ms).toBe(merge.steps[1]!.p50Ms);
    await expect(getRunResults(db.pool, bob, run.id)).rejects.toMatchObject({ status: 404 });
  });

  it("records a failed report without failing the run", async () => {
    const { testId } = await readyTest();
    const { run } = await createRun(db.pool, alice, testId);
    await setRunStatus(db.pool, run.id, "running");
    const { counts, merge } = mergedResults(restPlan());
    await saveResults(db.pool, run.id, counts, merge);
    await completeRun(db.pool, run.id, { error: { Error: "States.Timeout", Cause: "reporter timed out" } });
    expect(await getRun(db.pool, alice, run.id)).toMatchObject({ status: "completed", reportMd: null, reportError: "reporter timed out" });
  });

  it("fails a run once and never un-finishes a completed one", async () => {
    const { testId } = await readyTest();
    const { run } = await createRun(db.pool, alice, testId);
    expect(await failRun(db.pool, run.id, "Fargate task stopped")).toBe(true);
    expect(await failRun(db.pool, run.id, "second cleanup")).toBe(false);
    expect(await getRun(db.pool, alice, run.id)).toMatchObject({ status: "failed", error: "Fargate task stopped" });
    await expect(completeRun(db.pool, run.id, undefined)).rejects.toThrow();
    await expect(saveResults(db.pool, run.id, {}, mergedResults(restPlan()).merge)).rejects.toThrow(/failed/);
  });

  it("returns 404 for unknown and malformed run ids", async () => {
    await expect(getRun(db.pool, alice, NO_SUCH_ID)).rejects.toMatchObject({ status: 404 });
    await expect(getRun(db.pool, alice, "'; drop table runs; --")).rejects.toMatchObject({ status: 404 });
    await expect(getRunForRender(db.pool, NO_SUCH_ID)).rejects.toMatchObject({ status: 404 });
  });
});
