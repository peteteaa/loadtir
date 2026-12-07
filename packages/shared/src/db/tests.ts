import type { TestDetailDto, TestSummaryDto } from "../api";
import type { Caller, PlanningInput, TestStatus } from "../contracts";
import { AppError, isUuid, notFound } from "../errors";
import { CAPS, validatePlan, type Plan, type TargetKind } from "../plan";
import { lockUser } from "./locks";
import { withTransaction, type Pool, type Queryable } from "./pool";
import { listRunsForTest } from "./runs";
import { toTargetDto } from "./targets";

interface TestRow {
  id: string;
  target_id: string;
  target_name: string;
  goal: string;
  status: TestStatus;
  created_at: Date;
  updated_at: Date;
}

const SUMMARY_COLS = `t.id, t.target_id, g.name as target_name, t.goal, t.status, t.created_at, t.updated_at`;

function toSummary(r: TestRow): TestSummaryDto {
  return {
    id: r.id,
    targetId: r.target_id,
    targetName: r.target_name,
    goal: r.goal,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/**
 * tests-insert: creates the test in "planning" and returns the planning state machine's input.
 * `goal` must already have passed validateGoal().
 */
export async function insertTest(
  pool: Pool,
  caller: Caller,
  targetId: string,
  goal: string,
): Promise<{ test: TestSummaryDto; planning: PlanningInput }> {
  if (!isUuid(targetId)) throw notFound("Target");
  return withTransaction(pool, async (tx) => {
    await lockUser(tx, caller.sub);
    const { rows: targets } = await tx.query<{ id: string; name: string; kind: TargetKind; base_url: string; spec_url: string | null }>(
      "select id, name, kind, base_url, spec_url from targets where id = $1 and owner_sub = $2",
      [targetId, caller.sub],
    );
    const target = targets[0];
    if (!target) throw notFound("Target");
    const { rows: counted } = await tx.query<{ n: number }>(
      "select count(*)::int8 as n from tests where owner_sub = $1 and created_at > now() - interval '24 hours'",
      [caller.sub],
    );
    if (counted[0]!.n >= CAPS.maxTestsPerUserPerDay) {
      throw new AppError(429, `You can create at most ${CAPS.maxTestsPerUserPerDay} tests per day`);
    }
    const { rows } = await tx.query<Omit<TestRow, "target_name">>(
      `insert into tests (owner_sub, target_id, goal) values ($1, $2, $3)
       returning id, target_id, goal, status, created_at, updated_at`,
      [caller.sub, targetId, goal],
    );
    const test = toSummary({ ...rows[0]!, target_name: target.name });
    return {
      test,
      planning: {
        testId: test.id,
        goal,
        target: { id: target.id, kind: target.kind, baseUrl: target.base_url, specUrl: target.spec_url },
      },
    };
  });
}

export async function listTests(db: Queryable, caller: Caller): Promise<TestSummaryDto[]> {
  const { rows } = await db.query<TestRow>(
    `select ${SUMMARY_COLS} from tests t join targets g on g.id = t.target_id
     where t.owner_sub = $1 order by t.updated_at desc limit 100`,
    [caller.sub],
  );
  return rows.map(toSummary);
}

export async function getTest(db: Queryable, caller: Caller, id: string): Promise<TestDetailDto> {
  if (!isUuid(id)) throw notFound("Test");
  const { rows } = await db.query<
    TestRow & {
      plan: Plan | null;
      plan_source: "ai" | "user" | null;
      plan_error: string | null;
      g_id: string;
      g_kind: TargetKind;
      g_base_url: string;
      g_spec_url: string | null;
      g_created_at: Date;
    }
  >(
    `select ${SUMMARY_COLS}, t.plan, t.plan_source, t.plan_error,
            g.id as g_id, g.kind as g_kind, g.base_url as g_base_url, g.spec_url as g_spec_url, g.created_at as g_created_at
     from tests t join targets g on g.id = t.target_id
     where t.id = $1 and t.owner_sub = $2`,
    [id, caller.sub],
  );
  const r = rows[0];
  if (!r) throw notFound("Test");
  return {
    ...toSummary(r),
    target: toTargetDto({
      id: r.g_id,
      name: r.target_name,
      kind: r.g_kind,
      base_url: r.g_base_url,
      spec_url: r.g_spec_url,
      created_at: r.g_created_at,
    }),
    plan: r.plan,
    planSource: r.plan_source,
    planError: r.plan_error,
    runs: await listRunsForTest(db, caller, id),
  };
}

/**
 * The user's own edit from the review screen. Allowed once planning has finished, whether it
 * succeeded or failed (writing a plan by hand is how a failed plan is recovered).
 */
export async function updatePlan(pool: Pool, caller: Caller, id: string, plan: unknown): Promise<TestDetailDto> {
  if (!isUuid(id)) throw notFound("Test");
  await withTransaction(pool, async (tx) => {
    const { rows } = await tx.query<{ status: TestStatus; kind: TargetKind }>(
      `select t.status, g.kind from tests t join targets g on g.id = t.target_id
       where t.id = $1 and t.owner_sub = $2 for update of t`,
      [id, caller.sub],
    );
    const row = rows[0];
    if (!row) throw notFound("Test");
    if (row.status === "planning") throw new AppError(409, "The AI is still drafting this plan; wait for it to finish");
    const v = validatePlan(plan, { targetKind: row.kind });
    if (!v.ok) throw new AppError(400, "The plan isn't valid", v.errors);
    await tx.query(
      `update tests set plan = $2, plan_source = 'user', plan_error = null, status = 'plan_ready', updated_at = now()
       where id = $1`,
      [id, JSON.stringify(v.plan)],
    );
  });
  return getTest(pool, caller, id);
}

/**
 * save-plan (planning state machine). Only moves a test out of "planning", so a late or
 * retried execution can't overwrite a plan the user has since written by hand.
 * Returns false if the test was no longer planning.
 */
export async function savePlan(db: Queryable, testId: string, plan: Plan, discoveryKey: string | null): Promise<boolean> {
  const { rows } = await db.query<{ kind: TargetKind }>(
    "select g.kind from tests t join targets g on g.id = t.target_id where t.id = $1",
    [testId],
  );
  // The test may have been deleted while the planning pipeline ran: nothing to save.
  if (!rows[0]) return false;
  const v = validatePlan(plan, { targetKind: rows[0].kind });
  if (!v.ok) throw new Error(`refusing to save an invalid plan: ${v.errors.join("; ")}`);
  const res = await db.query(
    `update tests set plan = $2, plan_source = 'ai', plan_error = null, discovery_key = $3,
            status = 'plan_ready', updated_at = now()
     where id = $1 and status = 'planning'`,
    [testId, JSON.stringify(v.plan), discoveryKey],
  );
  return res.rowCount === 1;
}

/**
 * mark-plan-failed. Same "only from planning" rule as savePlan. A test deleted mid-planning
 * matches no row, so this is a no-op (false) too.
 */
export async function markPlanFailed(db: Queryable, testId: string, error: string): Promise<boolean> {
  const res = await db.query(
    `update tests set status = 'plan_failed', plan_error = $2, updated_at = now()
     where id = $1 and status = 'planning'`,
    [testId, error.slice(0, 2000)],
  );
  return res.rowCount === 1;
}

/**
 * Deletes the test and its runs and results (cascade). Refused while one of its runs is active.
 * A test still in "planning" can be deleted: save-plan and mark-plan-failed then match no row
 * and no-op.
 */
export async function deleteTest(pool: Pool, caller: Caller, id: string): Promise<void> {
  if (!isUuid(id)) throw notFound("Test");
  await withTransaction(pool, async (tx) => {
    // Same lock as createRun and deleteTarget, so a run can't start between the check and the delete.
    await lockUser(tx, caller.sub);
    const { rows } = await tx.query<{ active: boolean }>(
      `select exists (
         select 1 from runs r where r.test_id = tests.id and r.status in ('queued', 'running', 'merging', 'reporting')
       ) as active
       from tests where id = $1 and owner_sub = $2`,
      [id, caller.sub],
    );
    if (!rows[0]) throw notFound("Test");
    if (rows[0].active) throw new AppError(409, "A run of this test is in progress; wait for it to finish");
    await tx.query("delete from tests where id = $1 and owner_sub = $2", [id, caller.sub]);
  });
}
