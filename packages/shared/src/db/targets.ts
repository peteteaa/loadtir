import type { CreateTargetBody, TargetDto } from "../api";
import type { Caller } from "../contracts";
import { AppError, isUuid, notFound } from "../errors";
import { CAPS, type TargetKind } from "../plan";
import { lockUser } from "./locks";
import { withTransaction, type Pool, type Queryable } from "./pool";

interface TargetRow {
  id: string;
  name: string;
  kind: TargetKind;
  base_url: string;
  spec_url: string | null;
  created_at: Date;
}

const COLS = "id, name, kind, base_url, spec_url, created_at";

export function toTargetDto(r: TargetRow): TargetDto {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    baseUrl: r.base_url,
    specUrl: r.spec_url,
    createdAt: r.created_at.toISOString(),
  };
}

/** `input` must already have passed validateCreateTarget(). */
export async function createTarget(pool: Pool, caller: Caller, input: Required<CreateTargetBody>): Promise<TargetDto> {
  return withTransaction(pool, async (tx) => {
    await lockUser(tx, caller.sub);
    const { rows: counted } = await tx.query<{ n: number }>(
      "select count(*)::int8 as n from targets where owner_sub = $1",
      [caller.sub],
    );
    if (counted[0]!.n >= CAPS.maxTargetsPerUser) {
      throw new AppError(429, `You can have at most ${CAPS.maxTargetsPerUser} targets; delete one first`);
    }
    const { rows } = await tx.query<TargetRow>(
      `insert into targets (owner_sub, owner_email, name, kind, base_url, spec_url)
       values ($1, $2, $3, $4, $5, $6) returning ${COLS}`,
      [caller.sub, caller.email, input.name, input.kind, input.baseUrl, input.specUrl],
    );
    return toTargetDto(rows[0]!);
  });
}

export async function listTargets(db: Queryable, caller: Caller): Promise<TargetDto[]> {
  const { rows } = await db.query<TargetRow>(
    `select ${COLS} from targets where owner_sub = $1 order by created_at desc limit 100`,
    [caller.sub],
  );
  return rows.map(toTargetDto);
}

export async function getTarget(db: Queryable, caller: Caller, id: string): Promise<TargetDto> {
  if (!isUuid(id)) throw notFound("Target");
  const { rows } = await db.query<TargetRow>(`select ${COLS} from targets where id = $1 and owner_sub = $2`, [
    id,
    caller.sub,
  ]);
  if (!rows[0]) throw notFound("Target");
  return toTargetDto(rows[0]);
}

/** Deletes the target and its tests and runs. Refused while one of its runs is active. */
export async function deleteTarget(pool: Pool, caller: Caller, id: string): Promise<void> {
  if (!isUuid(id)) throw notFound("Target");
  await withTransaction(pool, async (tx) => {
    // Same lock as createRun, so a run can't start between the check and the delete.
    await lockUser(tx, caller.sub);
    const { rows } = await tx.query<{ active: boolean }>(
      `select exists (
         select 1 from runs r join tests t on t.id = r.test_id
         where t.target_id = targets.id and r.status in ('queued', 'running', 'merging', 'reporting')
       ) as active
       from targets where id = $1 and owner_sub = $2`,
      [id, caller.sub],
    );
    if (!rows[0]) throw notFound("Target");
    if (rows[0].active) throw new AppError(409, "A run against this target is in progress; wait for it to finish");
    await tx.query("delete from targets where id = $1 and owner_sub = $2", [id, caller.sub]);
  });
}
