import type { RunDetailDto, RunResultsDto, RunSummaryDto, RunTotals, StepResultDto } from "../api";
import { ACTIVE_RUN_STATUSES, type Caller, type MergeResult, type ReportResult, type RunInput, type RunStatus, type TestStatus } from "../contracts";
import { AppError, isUuid, notFound } from "../errors";
import { BUCKET_BOUNDS_MS, BUCKET_COUNT, type StepCounts } from "../histogram";
import { CAPS, checkAuthToken, planNeedsToken, totalDurationSec, validatePlan, type Plan, type TargetKind } from "../plan";
import { lockUser } from "./locks";
import { withTransaction, type Pool, type Queryable } from "./pool";

interface RunRow {
  id: string;
  test_id: string;
  status: RunStatus;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  error: string | null;
}

const SUMMARY_COLS = "r.id, r.test_id, r.status, r.created_at, r.started_at, r.finished_at, r.error";
const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toSummary(r: RunRow): RunSummaryDto {
  return {
    id: r.id,
    testId: r.test_id,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    error: r.error,
  };
}

export async function listRunsForTest(db: Queryable, caller: Caller, testId: string): Promise<RunSummaryDto[]> {
  const { rows } = await db.query<RunRow>(
    `select ${SUMMARY_COLS} from runs r where r.test_id = $1 and r.owner_sub = $2 order by r.created_at desc limit 20`,
    [testId, caller.sub],
  );
  return rows.map(toSummary);
}

/**
 * runs-create: the user approved the plan. Checks ownership, that there's a valid plan, and the
 * per-user caps, then inserts the run with a snapshot of the plan. All under the user's lock, so
 * a double-click can't create two runs.
 */
export async function createRun(
  pool: Pool,
  caller: Caller,
  testId: string,
  opts: { hasAuthToken?: boolean } = {},
): Promise<{ run: RunSummaryDto; input: RunInput }> {
  if (!isUuid(testId)) throw notFound("Test");
  return withTransaction(pool, async (tx) => {
    await lockUser(tx, caller.sub);
    const { rows: tests } = await tx.query<{ status: TestStatus; plan: Plan | null; kind: TargetKind }>(
      `select t.status, t.plan, g.kind from tests t join targets g on g.id = t.target_id
       where t.id = $1 and t.owner_sub = $2`,
      [testId, caller.sub],
    );
    const test = tests[0];
    if (!test) throw notFound("Test");
    if (test.status !== "plan_ready" || !test.plan) throw new AppError(409, "This test has no plan to run yet");
    // The schema or caps may have changed since the plan was saved.
    const v = validatePlan(test.plan, { targetKind: test.kind });
    if (!v.ok) throw new AppError(400, "The saved plan is no longer valid; edit it and try again", v.errors);
    if (planNeedsToken(v.plan) && opts.hasAuthToken !== true) throw new AppError(400, checkAuthToken(undefined)!);

    const { rows: counts } = await tx.query<{ active: number; today: number }>(
      `select count(*) filter (where status = any($2))::int8 as active,
              count(*) filter (where created_at > now() - interval '24 hours')::int8 as today
       from runs where owner_sub = $1`,
      [caller.sub, ACTIVE_RUN_STATUSES],
    );
    if (counts[0]!.active >= CAPS.maxActiveRunsPerUser) {
      throw new AppError(409, "You already have a run in progress; wait for it to finish");
    }
    if (counts[0]!.today >= CAPS.maxRunsPerUserPerDay) {
      throw new AppError(429, `You can start at most ${CAPS.maxRunsPerUserPerDay} runs per day`);
    }

    const { rows } = await tx.query<RunRow>(
      `insert into runs (test_id, owner_sub, plan) values ($1, $2, $3)
       returning id, test_id, status, created_at, started_at, finished_at, error`,
      [testId, caller.sub, JSON.stringify(v.plan)],
    );
    const run = toSummary(rows[0]!);
    return { run, input: { runId: run.id } };
  });
}

// ---- Run state machine steps (no caller: they act on a run id Step Functions was given) ----

/** What render-script needs. The target's base URL is read at run time, never taken from the plan. */
export async function getRunForRender(
  db: Queryable,
  runId: string,
): Promise<{ status: RunStatus; plan: Plan; goal: string; target: { kind: TargetKind; baseUrl: string } }> {
  const { rows } = await db.query<{ status: RunStatus; plan: Plan; goal: string; kind: TargetKind; base_url: string }>(
    `select r.status, r.plan, t.goal, g.kind, g.base_url
     from runs r join tests t on t.id = r.test_id join targets g on g.id = t.target_id
     where r.id = $1`,
    [runId],
  );
  const r = rows[0];
  if (!r) throw notFound("Run");
  return { status: r.status, plan: r.plan, goal: r.goal, target: { kind: r.kind, baseUrl: r.base_url } };
}

// Each forward move also accepts the status it moves to, so a retried state is a no-op.
const ALLOWED_FROM: Record<"running" | "merging", RunStatus[]> = {
  running: ["queued", "running"],
  merging: ["running", "merging"],
};

export async function setRunStatus(db: Queryable, runId: string, status: "running" | "merging"): Promise<void> {
  const res = await db.query(
    `update runs set status = $2, started_at = case when $2 = 'running' then coalesce(started_at, now()) else started_at end
     where id = $1 and status = any($3)`,
    [runId, status, ALLOWED_FROM[status]],
  );
  if (res.rowCount !== 1) throw new Error(`run ${runId} can't move to ${status}`);
}

/**
 * merge: stores the merged histograms and per-step stats and moves the run to "reporting".
 * Idempotent: a retry replaces the previous rows.
 */
export async function saveResults(
  pool: Pool,
  runId: string,
  counts: Record<string, StepCounts>,
  merge: MergeResult,
): Promise<void> {
  await withTransaction(pool, async (tx) => {
    const { rows } = await tx.query<{ status: RunStatus }>("select status from runs where id = $1 for update", [runId]);
    if (!rows[0]) throw notFound("Run");
    if (!["running", "merging", "reporting"].includes(rows[0].status)) {
      throw new Error(`run ${runId} is ${rows[0].status}; can't save results`);
    }
    await tx.query("delete from run_histograms where run_id = $1", [runId]);
    await tx.query("delete from run_endpoint_stats where run_id = $1", [runId]);

    const stepIds: string[] = [];
    const buckets: number[] = [];
    const values: number[] = [];
    for (const [stepId, c] of Object.entries(counts)) {
      if (c.buckets.length !== BUCKET_COUNT) throw new Error(`step ${stepId}: expected ${BUCKET_COUNT} buckets`);
      c.buckets.forEach((n, i) => {
        if (n > 0) {
          stepIds.push(stepId);
          buckets.push(i);
          values.push(n);
        }
      });
    }
    await tx.query(
      `insert into run_histograms (run_id, step_id, bucket, count)
       select $1, s, b, n from unnest($2::text[], $3::int2[], $4::int8[]) as x(s, b, n)`,
      [runId, stepIds, buckets, values],
    );
    for (const s of merge.steps) {
      await tx.query(
        `insert into run_endpoint_stats (run_id, step_id, label, requests, errors, rps, p50_ms, p95_ms, p99_ms)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [runId, s.stepId, s.label, s.requests, s.errors, s.rps, s.p50Ms, s.p95Ms, s.p99Ms],
      );
    }
    await tx.query("update runs set status = 'reporting', totals = $2 where id = $1", [
      runId,
      JSON.stringify(merge.totals),
    ]);
  });
}

/** mark-complete. The report is optional: the reporter's Catch lets a run finish without one. */
export async function completeRun(db: Queryable, runId: string, report: ReportResult | undefined): Promise<void> {
  const reportMd = report && "reportMd" in report ? report.reportMd : null;
  const reportError = report && "error" in report ? report.error.Cause || report.error.Error : null;
  const res = await db.query(
    `update runs set status = 'completed', finished_at = coalesce(finished_at, now()), report_md = $2, report_error = $3
     where id = $1 and status in ('reporting', 'completed')`,
    [runId, reportMd, reportError],
  );
  if (res.rowCount !== 1) throw new Error(`run ${runId} isn't ready to complete`);
}

/**
 * Runs completed before mark-complete cleaned report errors stored the whole Lambda error payload
 * (stack trace, file paths). Show only its errorMessage.
 */
export function readableReportError(stored: string | null): string | null {
  if (!stored || !stored.trimStart().startsWith("{")) return stored;
  try {
    const parsed = JSON.parse(stored) as { errorMessage?: unknown };
    if (typeof parsed.errorMessage === "string") return parsed.errorMessage.slice(0, 300);
  } catch {
    // not JSON after all
  }
  return "The report step failed";
}

/** cleanup (state machine Catch) and approve-run (if StartExecution fails). Never un-finishes a run. */
export async function failRun(db: Queryable, runId: string, error: string): Promise<boolean> {
  const res = await db.query(
    `update runs set status = 'failed', error = $2, finished_at = now()
     where id = $1 and status not in ('completed', 'failed')`,
    [runId, error.slice(0, 2000)],
  );
  return res.rowCount === 1;
}

// ---- Reads for the run status and results pages ----

export async function getRun(db: Queryable, caller: Caller, id: string): Promise<RunDetailDto> {
  if (!isUuid(id)) throw notFound("Run");
  const { rows } = await db.query<
    RunRow & { plan: Plan; totals: RunTotals | null; report_md: string | null; report_error: string | null }
  >(
    `select ${SUMMARY_COLS}, r.plan, r.totals, r.report_md, r.report_error
     from runs r where r.id = $1 and r.owner_sub = $2`,
    [id, caller.sub],
  );
  const r = rows[0];
  if (!r) throw notFound("Run");
  return { ...toSummary(r), plan: r.plan, totals: r.totals, reportMd: r.report_md, reportError: readableReportError(r.report_error) };
}

export async function getRunResults(db: Queryable, caller: Caller, id: string): Promise<RunResultsDto> {
  if (!isUuid(id)) throw notFound("Run");
  const { rows: runs } = await db.query<{ status: RunStatus; plan: Plan; totals: RunTotals | null }>(
    "select status, plan, totals from runs where id = $1 and owner_sub = $2",
    [id, caller.sub],
  );
  const run = runs[0];
  if (!run) throw notFound("Run");

  const { rows: stats } = await db.query<{
    step_id: string;
    label: string;
    requests: number;
    errors: number;
    rps: number;
    p50_ms: number | null;
    p95_ms: number | null;
    p99_ms: number | null;
  }>("select step_id, label, requests, errors, rps, p50_ms, p95_ms, p99_ms from run_endpoint_stats where run_id = $1", [id]);
  if (stats.length === 0 || !run.totals) throw new AppError(404, "Results aren't ready yet");

  const { rows: hist } = await db.query<{ step_id: string; bucket: number; count: number }>(
    "select step_id, bucket, count from run_histograms where run_id = $1",
    [id],
  );
  const bucketsByStep = new Map<string, number[]>();
  for (const h of hist) {
    const arr = bucketsByStep.get(h.step_id) ?? new Array<number>(BUCKET_COUNT).fill(0);
    arr[h.bucket] = h.count;
    bucketsByStep.set(h.step_id, arr);
  }

  // Plan order, so the results table matches the plan the user reviewed.
  const order = new Map(run.plan.steps.map((s, i) => [s.id, i]));
  const steps: StepResultDto[] = stats
    .map((s) => ({
      stepId: s.step_id,
      label: s.label,
      requests: s.requests,
      errors: s.errors,
      errorRate: s.requests ? s.errors / s.requests : 0,
      rps: s.rps,
      p50Ms: s.p50_ms,
      p95Ms: s.p95_ms,
      p99Ms: s.p99_ms,
      buckets: bucketsByStep.get(s.step_id) ?? new Array<number>(BUCKET_COUNT).fill(0),
    }))
    .sort((a, b) => (order.get(a.stepId) ?? 99) - (order.get(b.stepId) ?? 99));

  return {
    runId: id,
    status: run.status,
    durationSec: totalDurationSec(run.plan),
    totals: run.totals,
    steps,
    bucketBoundsMs: BUCKET_BOUNDS_MS.slice(0, -1) as number[],
  };
}
