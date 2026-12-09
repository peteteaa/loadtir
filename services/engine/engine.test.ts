import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { s3Keys, type Caller, type MergeResult, type RenderResult } from "@lt/shared/contracts";
import { BUCKET_COUNT, type ShardSummary } from "@lt/shared/histogram";
import { runTimeoutSec } from "@lt/shared/contracts";
import { totalDurationSec, type Plan } from "@lt/shared/plan";
import { startTestDb, type TestDb } from "@lt/shared/db/testing";
import { createTarget } from "@lt/shared/db/targets";
import { getTest, insertTest, savePlan } from "@lt/shared/db/tests";
import { getRun, getRunResults } from "@lt/shared/db/runs";
import { makeHandler as runsCreateH } from "../api/runs-create";
import { makeHandler as renderH, type Deps as RenderDeps } from "./render-script";
import { makeHandler as mergeH } from "./merge-run";
import { makeHandler as completeH } from "./mark-complete";
import { makeHandler as cleanupH } from "./cleanup";
import { makeHandler as savePlanH } from "./save-plan";
import { makeHandler as markPlanFailedH } from "./mark-plan-failed";

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
}, 120_000);
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await db.reset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const alice: Caller = { sub: "alice-sub", email: "alice@example.com" };
const NOW = Date.parse("2026-01-01T00:00:00Z");

const plan: Plan = {
  version: 1,
  title: "Two steps",
  targetKind: "rest",
  load: { startRps: 5, stages: [{ durationSec: 30, targetRps: 40 }, { durationSec: 30, targetRps: 40 }], maxVUs: 40 },
  shards: 3,
  steps: [
    { id: "list", kind: "http", method: "GET", path: "/products", weight: 3 },
    { id: "buy", kind: "http", method: "POST", path: "/checkout", body: { a: 1 }, weight: 1 },
  ],
};

/** In-memory S3: captures PutObject, serves GetObject, exposes a credentials provider. */
function fakeS3(expiration?: Date) {
  const objects = new Map<string, { body: string; contentType?: string; sse?: string }>();
  const deleted: string[] = [];
  let failDeletes = false;
  const client = {
    config: { credentials: async () => ({ accessKeyId: "a", secretAccessKey: "b", expiration }) },
    async send(cmd: PutObjectCommand | GetObjectCommand | DeleteObjectCommand) {
      const { Key } = cmd.input;
      if (cmd instanceof PutObjectCommand) {
        objects.set(Key!, { body: String(cmd.input.Body), contentType: cmd.input.ContentType, sse: cmd.input.ServerSideEncryption });
        return {};
      }
      if (cmd instanceof DeleteObjectCommand) {
        deleted.push(Key!);
        if (failDeletes) throw Object.assign(new Error("denied"), { name: "AccessDenied" });
        objects.delete(Key!);
        return {};
      }
      const o = objects.get(Key!);
      if (!o) throw Object.assign(new Error("nope"), { name: "NoSuchKey" });
      const bytes = Buffer.from(o.body);
      return { ContentLength: bytes.length, Body: { transformToByteArray: async () => new Uint8Array(bytes), transformToString: async () => o.body } };
    },
  };
  return { client, objects, deleted, failDeletes: (v: boolean) => (failDeletes = v) };
}

const presigned: Array<{ type: string; key: string; expiresIn: number; contentType?: string }> = [];
const fakePresign: RenderDeps["presign"] = async (_c, cmd, o) => {
  presigned.push({ type: cmd.constructor.name, key: cmd.input.Key!, expiresIn: o.expiresIn, contentType: (cmd.input as { ContentType?: string }).ContentType });
  return `https://fake.example/${cmd.input.Key}?expires=${o.expiresIn}`;
};

function setup(expiration?: Date) {
  const s3 = fakeS3(expiration);
  const common = { pool: () => db.pool, s3: () => s3.client as unknown as S3Client, bucket: () => "bkt" };
  return {
    s3,
    render: renderH({ ...common, presign: fakePresign, now: () => NOW }),
    merge: mergeH(common),
    complete: completeH({ pool: () => db.pool, s3: common.s3, bucket: common.bucket }),
    cleanup: cleanupH({ pool: () => db.pool, s3: common.s3, bucket: common.bucket }),
  };
}

async function queuedRun(p: Plan = plan) {
  const target = await createTarget(db.pool, alice, { name: "Shop", kind: "rest", baseUrl: "https://shop.example.com/api", specUrl: "https://shop.example.com/o.json" });
  const { test } = await insertTest(db.pool, alice, target.id, "Hold 40 rps");
  await savePlan(db.pool, test.id, p, null);
  const res = await runsCreateH({ pool: () => db.pool })({ caller: alice, testId: test.id, hasAuthToken: true });
  if (!res.ok) throw new Error("runs-create failed");
  return { runId: res.input.runId, testId: test.id };
}

function summary(shard: number): ShardSummary {
  const list = new Array<number>(BUCKET_COUNT).fill(0);
  list[3] = 100;
  const buy = new Array<number>(BUCKET_COUNT).fill(0);
  buy[10] = 40;
  return {
    version: 1,
    shard,
    testRunDurationMs: 60_000,
    steps: { list: { errors: 2, buckets: list }, buy: { errors: 1, buckets: buy } },
    k6: { iterations: 0, droppedIterations: 0, vusMax: 10 },
  };
}

describe("engine end to end", () => {
  it("runs-create → render → shards write summaries → merge → mark-complete → results", async () => {
    presigned.length = 0;
    const { runId } = await queuedRun();
    const { s3, render, merge, complete } = setup();

    const rendered: RenderResult = await render({ runId });
    const timeoutSec = runTimeoutSec(totalDurationSec(plan));
    expect(rendered).toMatchObject({ durationSec: 60, timeoutSec, goal: "Hold 40 rps" });
    expect(rendered.shards.map((s) => s.index)).toEqual([0, 1, 2]);
    expect(rendered.shards[1]!.summaryUrl).toContain(s3Keys.shardSummary(runId, 1));
    expect(s3.objects.get(s3Keys.script(runId))).toMatchObject({ contentType: "application/javascript" });
    expect(s3.objects.get(s3Keys.script(runId))!.body).toContain("shop.example.com");
    expect((await getRun(db.pool, alice, runId)).status).toBe("running");
    // 1 GET for the script + 1 PUT per shard, lifetime = timeoutSec, and no ContentType on the PUTs.
    expect(presigned.map((p) => p.type)).toEqual(["GetObjectCommand", "PutObjectCommand", "PutObjectCommand", "PutObjectCommand"]);
    expect(presigned.every((p) => p.expiresIn === timeoutSec)).toBe(true);
    expect(presigned.filter((p) => p.type === "PutObjectCommand").every((p) => p.contentType === undefined)).toBe(true);

    for (const s of rendered.shards) s3.objects.set(s3Keys.shardSummary(runId, s.index), { body: JSON.stringify(summary(s.index)) });

    const merged: MergeResult = await merge({ runId, render: rendered });
    expect(merged.missingShards).toEqual([]);
    expect(merged.totals.requests).toBe(3 * 140);
    expect(merged.totals.errors).toBe(3 * 3);
    expect((await getRun(db.pool, alice, runId)).status).toBe("reporting");

    const out = await complete({ runId, render: rendered, merge: merged, report: { reportMd: "# ok" } });
    expect(out).toEqual({ runId });

    const results = await getRunResults(db.pool, alice, runId);
    expect(results.status).toBe("completed");
    expect(results.totals.requests).toBe(420);
    const byId = Object.fromEntries(results.steps.map((s) => [s.stepId, s]));
    expect(byId.list).toMatchObject({ requests: 300, errors: 6 });
    expect(byId.buy).toMatchObject({ requests: 120, errors: 3 });
    expect((await getRun(db.pool, alice, runId)).reportMd).toBe("# ok");
  });

  it("merge with a missing shard throws ShardsMissing; cleanup marks the run failed", async () => {
    const { runId } = await queuedRun();
    const { s3, render, merge, cleanup } = setup();
    const rendered = await render({ runId });
    s3.objects.set(s3Keys.shardSummary(runId, 1), { body: JSON.stringify(summary(1)) });
    // shard 0 missing; shard 2 is garbage
    s3.objects.set(s3Keys.shardSummary(runId, 2), { body: "{not json" });

    const err = await merge({ runId, render: rendered }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ShardsMissing");
    expect(err.message).toBe("Shards 1 and 3 didn't report results");
    expect((await getRun(db.pool, alice, runId)).status).toBe("merging");

    const lambdaCause = JSON.stringify({ errorType: err.name, errorMessage: err.message, trace: [] });
    expect(await cleanup({ runId, error: { Error: "ShardsMissing", Cause: lambdaCause } })).toEqual({ failed: true });
    expect(await getRun(db.pool, alice, runId)).toMatchObject({ status: "failed", error: "Shards 1 and 3 didn't report results" });
  });

  it("refuses oversized summaries", async () => {
    const { runId } = await queuedRun();
    const { s3, render, merge } = setup();
    const rendered = await render({ runId });
    for (const s of rendered.shards) s3.objects.set(s3Keys.shardSummary(runId, s.index), { body: JSON.stringify(summary(s.index)) });
    s3.objects.set(s3Keys.shardSummary(runId, 0), { body: " ".repeat(1024 * 1024 + 1) + JSON.stringify(summary(0)) });
    await expect(merge({ runId, render: rendered })).rejects.toMatchObject({ name: "ShardsMissing", message: "Shard 1 didn't report results" });
  });

  it("render-script throws SigningCredentialsExpireTooSoon when credentials expire before the run could end", async () => {
    const { runId } = await queuedRun();
    const soon = setup(new Date(NOW + 30 * 60_000)); // 60s plan + 600s => 660s needed; 30 min is fine
    await expect(soon.render({ runId })).resolves.toBeDefined();
    await db.pool.query("update runs set status = 'failed'");
    const { runId: run2 } = await queuedRun();
    const tooSoon = setup(new Date(NOW + 5 * 60_000));
    await expect(tooSoon.render({ runId: run2 })).rejects.toMatchObject({ name: "SigningCredentialsExpireTooSoon" });
    expect(tooSoon.s3.objects.size).toBe(0);
  });

  it("render-script refuses a completed run and a bad id", async () => {
    const { runId } = await queuedRun();
    const { render } = setup();
    await db.pool.query("update runs set status = 'completed' where id = $1", [runId]);
    await expect(render({ runId })).rejects.toMatchObject({ name: "RunNotRunnable" });
    await expect(render({ runId: "nope" })).rejects.toMatchObject({ name: "RunNotRunnable" });
  });

  it("render-script is retry-safe (running → running)", async () => {
    const { runId } = await queuedRun();
    const { render } = setup();
    await render({ runId });
    await expect(render({ runId })).resolves.toBeDefined();
  });

  describe("auth token", () => {
    const tokenPlan: Plan = {
      ...plan,
      auth: { instructions: "Paste a bearer token." },
      steps: [{ id: "me", kind: "http", method: "GET", path: "/me", headers: { Authorization: "Bearer {{token}}" }, query: { k: "{{token}}" }, weight: 1 }],
    };
    const TOKEN = 'ab"c\\d$&e';

    it("render reads the token object, puts it in the uploaded script only, then deletes the object", async () => {
      const { runId } = await queuedRun(tokenPlan);
      const { s3, render } = setup();
      s3.objects.set(s3Keys.authToken(runId), { body: JSON.stringify({ token: TOKEN }) });
      const rendered = await render({ runId });
      const script = s3.objects.get(s3Keys.script(runId))!;
      expect(script.sse).toBe("AES256");
      expect(script.body).toContain(JSON.stringify("Bearer " + TOKEN));
      expect(JSON.stringify(rendered)).not.toContain("d$&e");
      expect(JSON.stringify(rendered)).toContain("{{token}}");
      expect(s3.deleted).toEqual([s3Keys.authToken(runId)]);
      expect(s3.objects.has(s3Keys.authToken(runId))).toBe(false);
    });

    it("a missing or malformed token object fails with AuthTokenMissing", async () => {
      const { runId } = await queuedRun(tokenPlan);
      const { s3, render } = setup();
      await expect(render({ runId })).rejects.toMatchObject({
        name: "AuthTokenMissing",
        message: "This run needs an auth token. Start it again and enter the token.",
      });
      s3.objects.set(s3Keys.authToken(runId), { body: "{}" });
      await expect(render({ runId })).rejects.toMatchObject({ name: "AuthTokenMissing" });
      expect(s3.objects.has(s3Keys.script(runId))).toBe(false);
    });

    it("a failing delete of the token object doesn't fail the render", async () => {
      const { runId } = await queuedRun(tokenPlan);
      const { s3, render } = setup();
      vi.spyOn(console, "error").mockImplementation(() => {});
      s3.failDeletes(true);
      s3.objects.set(s3Keys.authToken(runId), { body: JSON.stringify({ token: "t" }) });
      await expect(render({ runId })).resolves.toBeDefined();
    });

    it("plans without {{token}} never touch the token object", async () => {
      const { runId } = await queuedRun();
      const { s3, render } = setup();
      await render({ runId });
      expect(s3.deleted).toEqual([]);
    });

    it("cleanup and mark-complete delete the script and token objects, even when deletes fail", async () => {
      const { runId } = await queuedRun(tokenPlan);
      const { s3, cleanup, complete } = setup();
      vi.spyOn(console, "error").mockImplementation(() => {});
      for (const k of [s3Keys.script(runId), s3Keys.authToken(runId)]) s3.objects.set(k, { body: "x" });
      await cleanup({ runId, error: { Error: "FAILED", Cause: "" } });
      expect(s3.deleted).toEqual([s3Keys.script(runId), s3Keys.authToken(runId)]);
      expect(s3.objects.size).toBe(0);

      s3.deleted.length = 0;
      s3.failDeletes(true);
      await db.pool.query("update runs set status = 'reporting', error = null where id = $1", [runId]);
      await expect(complete({ runId, render: {} as never, merge: {} as never })).resolves.toEqual({ runId });
      expect(s3.deleted).toEqual([s3Keys.script(runId), s3Keys.authToken(runId)]);
    });
  });

  it("cleanup skips non-UUID run ids and never un-completes a run", async () => {
    const { cleanup } = setup();
    expect(await cleanup({ runId: "garbage", error: { Error: "FAILED", Cause: "" } })).toEqual({ failed: false });
    const { runId } = await queuedRun();
    await db.pool.query("update runs set status = 'completed' where id = $1", [runId]);
    expect(await cleanup({ runId, error: { Error: "TIMED_OUT", Cause: "" } })).toEqual({ failed: false });
  });
});

describe("planning handlers", () => {
  const planning = async () => {
    const target = await createTarget(db.pool, alice, { name: "Shop", kind: "rest", baseUrl: "https://shop.example.com/api", specUrl: "https://shop.example.com/o.json" });
    const { test, planning } = await insertTest(db.pool, alice, target.id, "goal");
    return { test, planning };
  };

  it("save-plan stores a valid plan", async () => {
    const { test, planning: p } = await planning();
    const out = await savePlanH({ pool: () => db.pool })({ ...p, discovery: { discoveryKey: "discovery/x.json", endpointCount: 2 }, planner: { plan, attempts: 1 } });
    expect(out).toEqual({ saved: true });
    expect(await getTest(db.pool, alice, test.id)).toMatchObject({ status: "plan_ready", planSource: "ai" });
  });

  it("save-plan throws PlanInvalid for an invalid plan", async () => {
    const { test, planning: p } = await planning();
    const bad = { ...plan, shards: 50 } as Plan;
    await expect(
      savePlanH({ pool: () => db.pool })({ ...p, discovery: { discoveryKey: "k", endpointCount: 1 }, planner: { plan: bad, attempts: 1 } }),
    ).rejects.toMatchObject({ name: "PlanInvalid" });
    expect((await getTest(db.pool, alice, test.id)).status).toBe("planning");
  });

  it("mark-plan-failed records a user-safe message", async () => {
    const { test } = await planning();
    const h = markPlanFailedH({ pool: () => db.pool });
    expect(await h({ testId: test.id, error: { Error: "States.Timeout", Cause: "" } })).toEqual({ failed: true });
    expect(await getTest(db.pool, alice, test.id)).toMatchObject({ status: "plan_failed", planError: "Planning timed out" });
    expect(await h({ testId: "garbage", error: { Error: "FAILED", Cause: "" } })).toEqual({ failed: false });
  });
});

describe("default presigner", () => {
  it("signs offline with the expected expiry and without content-type in the signed headers", async () => {
    const client = new S3Client({ region: "us-east-1", credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "x" } });
    const put = await getSignedUrl(client, new PutObjectCommand({ Bucket: "bkt", Key: "runs/r/shard-0.json" }), { expiresIn: 660 });
    const u = new URL(put);
    expect(u.searchParams.get("X-Amz-Expires")).toBe("660");
    expect(u.searchParams.get("X-Amz-SignedHeaders")!.toLowerCase()).not.toContain("content-type");

    // And through the handler's real default presign dependency.
    const { defaultDeps } = await import("./render-script");
    const url = await defaultDeps.presign(client, new PutObjectCommand({ Bucket: "bkt", Key: "k" }), { expiresIn: 1234 });
    expect(new URL(url).searchParams.get("X-Amz-Expires")).toBe("1234");
  });
});
