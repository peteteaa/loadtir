import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Plan } from "@lt/shared/plan";
import { startTestDb, type TestDb } from "@lt/shared/db/testing";
import { createTarget } from "@lt/shared/db/targets";
import { insertTest, savePlan } from "@lt/shared/db/tests";
import { failRun } from "@lt/shared/db/runs";
import { apiEvent, fakeClient, fakeLambda } from "../lib/testing";
import { makeHandler as targetsH } from "./targets";
import { makeHandler as testsH } from "./tests";
import { makeHandler as runsH } from "./runs";
import { makeHandler as testsInsertH } from "./tests-insert";
import { makeHandler as runsCreateH } from "./runs-create";
import { makeHandler as createTestH } from "./create-test";
import { makeHandler as approveRunH } from "./approve-run";

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
}, 120_000);
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await db.reset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const alice = { sub: "alice-sub", email: "alice@example.com" };
const NO_SUCH = "00000000-0000-4000-8000-000000000000";
const deps = { pool: () => db.pool };
const targets = targetsH(deps);
const tests = testsH(deps);
const runs = runsH(deps);
const json = (r: { body: string }) => JSON.parse(r.body);

const plan: Plan = {
  version: 1,
  title: "Mix",
  targetKind: "rest",
  load: { startRps: 5, stages: [{ durationSec: 30, targetRps: 20 }], maxVUs: 20 },
  shards: 1,
  steps: [{ id: "list", kind: "http", method: "GET", path: "/products", weight: 1 }],
};
const targetBody = { name: "Shop", kind: "rest", baseUrl: "https://shop.example.com/api", specUrl: "https://shop.example.com/openapi.json" };

async function readyTest() {
  const target = await createTarget(db.pool, alice, { ...targetBody, kind: "rest" as const });
  const { test } = await insertTest(db.pool, alice, target.id, "goal");
  await savePlan(db.pool, test.id, plan, null);
  return { target, testId: test.id };
}

describe("targets", () => {
  it("create, list, get, delete", async () => {
    const created = await targets(apiEvent({ method: "POST", resource: "/targets", body: targetBody }));
    expect(created.statusCode).toBe(201);
    const id = json(created).id;
    expect(json(await targets(apiEvent({ method: "GET", resource: "/targets" }))).targets).toHaveLength(1);
    expect(json(await targets(apiEvent({ method: "GET", resource: "/targets/{id}", id }))).name).toBe("Shop");
    const del = await targets(apiEvent({ method: "DELETE", resource: "/targets/{id}", id }));
    expect(del).toMatchObject({ statusCode: 204, body: "" });
  });
  it("REST target without a spec URL is stored with specUrl null", async () => {
    const { specUrl: _omit, ...noSpec } = targetBody;
    const created = await targets(apiEvent({ method: "POST", resource: "/targets", body: noSpec }));
    expect(created.statusCode).toBe(201);
    expect(json(await targets(apiEvent({ method: "GET", resource: "/targets/{id}", id: json(created).id }))).specUrl).toBeNull();
  });
  it("400 with details on validation errors", async () => {
    const res = await targets(apiEvent({ method: "POST", resource: "/targets", body: { name: "", kind: "rest", baseUrl: "http://localhost" } }));
    expect(res.statusCode).toBe(400);
    expect(json(res).details.length).toBeGreaterThan(0);
  });
  it("404 on another user's target and unknown routes", async () => {
    const t = await createTarget(db.pool, alice, { ...targetBody, kind: "rest" as const });
    expect((await targets(apiEvent({ method: "GET", resource: "/targets/{id}", id: t.id, sub: "bob" }))).statusCode).toBe(404);
    expect((await targets(apiEvent({ method: "PATCH", resource: "/targets" }))).statusCode).toBe(404);
  });
});

describe("tests and runs", () => {
  it("list, get, update plan", async () => {
    const { testId } = await readyTest();
    expect(json(await tests(apiEvent({ method: "GET", resource: "/tests" }))).tests).toHaveLength(1);
    expect(json(await tests(apiEvent({ method: "GET", resource: "/tests/{id}", id: testId }))).plan.title).toBe("Mix");
    const put = await tests(apiEvent({ method: "PUT", resource: "/tests/{id}/plan", id: testId, body: { plan: { ...plan, title: "Edited" } } }));
    expect(put.statusCode).toBe(200);
    expect(json(put)).toMatchObject({ planSource: "user", plan: { title: "Edited" } });
  });
  it("PUT plan: 400 with details for an invalid plan; 404 for another user", async () => {
    const { testId } = await readyTest();
    const bad = await tests(apiEvent({ method: "PUT", resource: "/tests/{id}/plan", id: testId, body: { plan: { ...plan, shards: 99 } } }));
    expect(bad.statusCode).toBe(400);
    expect(json(bad).details.length).toBeGreaterThan(0);
    expect((await tests(apiEvent({ method: "PUT", resource: "/tests/{id}/plan", id: testId, sub: "bob", body: { plan } }))).statusCode).toBe(404);
    expect((await tests(apiEvent({ method: "PUT", resource: "/tests/{id}/plan", id: testId, body: {} }))).statusCode).toBe(400);
  });
  it("DELETE /tests/{id}: 204, then 404; 404 for another user; 409 with an active run", async () => {
    const { testId } = await readyTest();
    const del = (sub?: string, id = testId) => tests(apiEvent({ method: "DELETE", resource: "/tests/{id}", id, sub }));
    expect((await del("bob")).statusCode).toBe(404);
    const { run } = unwrapData(await runsCreateH(deps)({ caller: alice, testId }));
    const busy = await del();
    expect(busy.statusCode).toBe(409);
    expect(json(busy).error).toMatch(/in progress/);
    await failRun(db.pool, run.id, "stopped");
    expect(await del()).toMatchObject({ statusCode: 204, body: "" });
    expect((await del()).statusCode).toBe(404);
    expect((await del(undefined, "nope")).statusCode).toBe(404);
  });
  it("get run and results", async () => {
    const { testId } = await readyTest();
    const { run } = unwrapData(await runsCreateH(deps)({ caller: alice, testId }));
    const got = await runs(apiEvent({ method: "GET", resource: "/runs/{id}", id: run.id }));
    expect(json(got)).toMatchObject({ id: run.id, status: "queued" });
    expect((await runs(apiEvent({ method: "GET", resource: "/runs/{id}/results", id: run.id }))).statusCode).toBe(404);
    expect((await runs(apiEvent({ method: "GET", resource: "/runs/{id}", id: run.id, sub: "bob" }))).statusCode).toBe(404);
    expect((await runs(apiEvent({ method: "GET", resource: "/runs/{id}", id: "nope" }))).statusCode).toBe(404);
  });
});

function unwrapData<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`not ok: ${JSON.stringify(r)}`);
  return r as never;
}

describe("data lambdas", () => {
  it("tests-insert returns ok/test/planning; runs 404 as DataResult", async () => {
    const target = await createTarget(db.pool, alice, { ...targetBody, kind: "rest" as const });
    const res = unwrapData(await testsInsertH(deps)({ caller: alice, targetId: target.id, goal: "g" }));
    expect(res.test.status).toBe("planning");
    expect(res.planning).toMatchObject({ testId: res.test.id, goal: "g", target: { id: target.id } });
    expect(await testsInsertH(deps)({ caller: alice, targetId: NO_SUCH, goal: "g" })).toMatchObject({ ok: false, status: 404 });
  });
  it("runs-create: second active run is a 409/429 DataResult", async () => {
    const { testId } = await readyTest();
    const first = await runsCreateH(deps)({ caller: alice, testId });
    expect(first.ok).toBe(true);
    const second = await runsCreateH(deps)({ caller: alice, testId });
    expect(second.ok).toBe(false);
    expect([409, 429]).toContain((second as { status: number }).status);
  });
});

describe("create-test", () => {
  const env = { CORS_ORIGINS: "", TURNSTILE_SECRET: "s", API_FN: "api", ENGINE_FN: "eng", PLANNING_SM_ARN: "arn:sm" };
  function setup(opts: { turnstile?: boolean; sfn?: (input: any) => unknown; insert?: (req: any) => unknown } = {}) {
    const insert = testsInsertH(deps);
    const lambda = fakeLambda({ api: (p) => (opts.insert ?? insert)(p.request), eng: () => ({}) });
    const sfn = fakeClient((_n, input) => (opts.sfn ? opts.sfn(input) : {}));
    const verify = vi.fn(async () => opts.turnstile ?? true);
    const handler = createTestH({ lambda: () => lambda as never, sfn: () => sfn as never, verifyTurnstile: verify, env: () => env });
    return { handler, lambda, sfn, verify };
  }
  const post = (body: unknown) => apiEvent({ method: "POST", resource: "/tests", body });

  it("happy path: inserts then starts planning named by testId", async () => {
    const target = await createTarget(db.pool, alice, { ...targetBody, kind: "rest" as const });
    const { handler, sfn } = setup();
    const res = await handler(post({ targetId: target.id, goal: " Hold 50 rps ", turnstileToken: "t" }));
    expect(res.statusCode).toBe(202);
    const test = json(res);
    expect(test).toMatchObject({ goal: "Hold 50 rps", status: "planning" });
    expect(sfn.sent[0]!.name).toBe("StartExecutionCommand");
    expect(sfn.sent[0]!.input).toMatchObject({ stateMachineArn: "arn:sm", name: test.id });
    expect(JSON.parse(sfn.sent[0]!.input.input).testId).toBe(test.id);
  });
  it("validation 400s", async () => {
    const { handler, lambda } = setup();
    const res = await handler(post({ targetId: "x", goal: "", turnstileToken: "t" }));
    expect(res.statusCode).toBe(400);
    expect(json(res).details).toBeDefined();
    expect((await handler(post({ goal: "g", turnstileToken: "t" }))).statusCode).toBe(400);
    expect(lambda.sent).toHaveLength(0);
  });
  it("Turnstile false: 403 and nothing invoked", async () => {
    const { handler, lambda, sfn } = setup({ turnstile: false });
    const res = await handler(post({ targetId: NO_SUCH, goal: "g", turnstileToken: "t" }));
    expect(res.statusCode).toBe(403);
    expect(lambda.sent).toHaveLength(0);
    expect(sfn.sent).toHaveLength(0);
  });
  it("surfaces insert errors with their status (404 for another user's target)", async () => {
    const { handler, sfn } = setup();
    const res = await handler(post({ targetId: NO_SUCH, goal: "g", turnstileToken: "t" }));
    expect(res.statusCode).toBe(404);
    expect(sfn.sent).toHaveLength(0);
  });
  it("surfaces a 429 DataResult", async () => {
    const lambda = fakeLambda({ api: () => ({ ok: false, status: 429, error: "cap" }) });
    const handler = createTestH({ lambda: () => lambda as never, sfn: () => fakeClient(() => ({})) as never, verifyTurnstile: async () => true, env: () => env });
    expect((await handler(post({ targetId: NO_SUCH, goal: "g", turnstileToken: "t" }))).statusCode).toBe(429);
  });
  it("StartExecution failure: mark-plan-failed (Event) then 500", async () => {
    const target = await createTarget(db.pool, alice, { ...targetBody, kind: "rest" as const });
    const { handler, lambda } = setup({ sfn: () => { throw new Error("sfn down"); } });
    const res = await handler(post({ targetId: target.id, goal: "g", turnstileToken: "t" }));
    expect(res.statusCode).toBe(500);
    const mpf = lambda.sent.find((s) => s.input.FunctionName === "eng")!;
    expect(mpf.input.InvocationType).toBe("Event");
    expect(JSON.parse(Buffer.from(mpf.input.Payload).toString())).toMatchObject({
      step: "mark-plan-failed",
      input: { error: { Error: "StartExecutionFailed", Cause: "Couldn't start planning. Try again." } },
    });
  });
  it("ExecutionAlreadyExists counts as success", async () => {
    const target = await createTarget(db.pool, alice, { ...targetBody, kind: "rest" as const });
    const { handler, lambda } = setup({ sfn: () => { throw Object.assign(new Error("exists"), { name: "ExecutionAlreadyExists" }); } });
    expect((await handler(post({ targetId: target.id, goal: "g", turnstileToken: "t" }))).statusCode).toBe(202);
    expect(lambda.sent.some((s) => s.input.FunctionName === "eng")).toBe(false);
  });
});

describe("approve-run", () => {
  const env = { API_FN: "api", ENGINE_FN: "eng", RUN_SM_ARN: "arn:run", DATA_BUCKET: "bkt" };
  async function tokenTest() {
    const target = await createTarget(db.pool, alice, { ...targetBody, kind: "rest" as const });
    const { test } = await insertTest(db.pool, alice, target.id, "goal");
    const tokenPlan: Plan = {
      ...plan,
      auth: { instructions: "Paste a bearer token." },
      steps: [{ id: "me", kind: "http", method: "GET", path: "/me", headers: { Authorization: "Bearer {{token}}" }, weight: 1 }],
    };
    await savePlan(db.pool, test.id, tokenPlan, null);
    return test.id;
  }
  function setup(sfnFail?: Error, s3Fail?: Error) {
    const lambda = fakeLambda({ api: (p) => runsCreateH(deps)(p.request), eng: () => ({}) });
    const sfn = fakeClient(() => {
      if (sfnFail) throw sfnFail;
      return {};
    });
    const order: string[] = [];
    const s3 = fakeClient(() => {
      order.push("s3");
      if (s3Fail) throw s3Fail;
      return {};
    });
    const sfnSend = sfn.send.bind(sfn);
    sfn.send = async (cmd: never) => (order.push("sfn"), sfnSend(cmd));
    return {
      lambda,
      sfn,
      s3,
      order,
      handler: approveRunH({ lambda: () => lambda as never, sfn: () => sfn as never, s3: () => s3 as never, env: () => env }),
    };
  }
  const post = (id: string, body?: unknown) => apiEvent({ method: "POST", resource: "/tests/{id}/runs", id, body });
  const apiInvokes = (lambda: ReturnType<typeof setup>["lambda"]) =>
    lambda.sent.filter((s) => s.input.FunctionName === "api").map((s) => JSON.parse(Buffer.from(s.input.Payload).toString()));

  it("happy path: 202 and execution named by runId", async () => {
    const { testId } = await readyTest();
    const { handler, sfn } = setup();
    const res = await handler(post(testId));
    expect(res.statusCode).toBe(202);
    const run = json(res);
    expect(run).toMatchObject({ testId, status: "queued" });
    expect(sfn.sent[0]!.input).toMatchObject({ stateMachineArn: "arn:run", name: run.id, input: JSON.stringify({ runId: run.id }) });
  });
  it("no body: runs-create is told hasAuthToken false, and S3 is untouched", async () => {
    const { testId } = await readyTest();
    const { handler, lambda, s3 } = setup();
    expect((await handler(post(testId))).statusCode).toBe(202);
    expect(apiInvokes(lambda)[0].request.hasAuthToken).toBe(false);
    expect(s3.sent).toHaveLength(0);
  });
  it("a plan that uses {{token}} needs one: 400 and no run, S3 or SFN call", async () => {
    const testId = await tokenTest();
    const { handler, sfn, s3 } = setup();
    const res = await handler(post(testId));
    expect(res.statusCode).toBe(400);
    expect(json(res).error).toBe("authToken: required, because this plan uses {{token}}");
    expect(s3.sent).toHaveLength(0);
    expect(sfn.sent).toHaveLength(0);
    expect((await db.pool.query("select count(*)::int as n from runs")).rows[0].n).toBe(0);
  });
  it("writes the token to S3 with SSE before StartExecution, and keeps it out of the SFN input", async () => {
    const testId = await tokenTest();
    const { handler, sfn, s3, order, lambda } = setup();
    const res = await handler(post(testId, { authToken: "s3cret-tok" }));
    expect(res.statusCode).toBe(202);
    expect(order).toEqual(["s3", "sfn"]);
    const run = json(res);
    expect(s3.sent[0]).toMatchObject({
      name: "PutObjectCommand",
      input: { Bucket: "bkt", Key: `runs/${run.id}/auth-token.json`, Body: JSON.stringify({ token: "s3cret-tok" }), ContentType: "application/json", ServerSideEncryption: "AES256" },
    });
    expect(JSON.stringify(sfn.sent)).not.toContain("s3cret-tok");
    expect(JSON.stringify(lambda.sent.map((l) => Buffer.from(l.input.Payload).toString()))).not.toContain("s3cret-tok");
    expect(apiInvokes(lambda)[0].request.hasAuthToken).toBe(true);
    expect(JSON.stringify(json(res))).not.toContain("s3cret-tok");
  });
  it("an invalid token is a 400 and nothing is invoked", async () => {
    const { testId } = await readyTest();
    const { handler, lambda, sfn, s3 } = setup();
    for (const authToken of ["", "   ", "two\nlines", 5, "x".repeat(4097)]) {
      expect((await handler(post(testId, { authToken }))).statusCode).toBe(400);
    }
    expect((await handler(apiEvent({ method: "POST", resource: "/tests/{id}/runs", id: testId, rawBody: "{nope" }))).statusCode).toBe(400);
    expect(lambda.sent).toHaveLength(0);
    expect(sfn.sent).toHaveLength(0);
    expect(s3.sent).toHaveLength(0);
  });
  it("S3 write failure: cleanup (Event), no StartExecution, 500, and the token isn't logged", async () => {
    const testId = await tokenTest();
    const { handler, lambda, sfn } = setup(undefined, new Error("s3 down"));
    expect((await handler(post(testId, { authToken: "s3cret-tok" }))).statusCode).toBe(500);
    expect(sfn.sent).toHaveLength(0);
    const cl = lambda.sent.find((s) => s.input.FunctionName === "eng")!;
    expect(JSON.parse(Buffer.from(cl.input.Payload).toString())).toMatchObject({
      step: "cleanup",
      input: { error: { Error: "StartExecutionFailed", Cause: "Couldn't start the run. Try again." } },
    });
    expect(JSON.stringify((console.error as any).mock.calls)).not.toContain("s3cret-tok");
  });
  it("404 for another user's test; 409/429 for a second active run", async () => {
    const { testId } = await readyTest();
    const { handler, sfn } = setup();
    expect((await handler(apiEvent({ method: "POST", resource: "/tests/{id}/runs", id: testId, sub: "bob" }))).statusCode).toBe(404);
    expect((await handler(post(testId))).statusCode).toBe(202);
    const second = await handler(post(testId));
    expect([409, 429]).toContain(second.statusCode);
    expect(sfn.sent).toHaveLength(1);
  });
  it("StartExecution failure: cleanup (Event) then 500", async () => {
    const { testId } = await readyTest();
    const { handler, lambda } = setup(new Error("sfn down"));
    expect((await handler(post(testId))).statusCode).toBe(500);
    const cl = lambda.sent.find((s) => s.input.FunctionName === "eng")!;
    expect(cl.input.InvocationType).toBe("Event");
    expect(JSON.parse(Buffer.from(cl.input.Payload).toString())).toMatchObject({
      step: "cleanup",
      input: { error: { Error: "StartExecutionFailed", Cause: "Couldn't start the run. Try again." } },
    });
  });
});
