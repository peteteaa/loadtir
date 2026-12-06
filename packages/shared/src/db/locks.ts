import type { Queryable } from "./pool";

// Namespace for per-user advisory locks (the migrate lock uses the single-key form).
const USER_LOCK_NS = 0x4c54;

/**
 * Serializes one user's cap checks (active runs, daily limits, target count) with the inserts
 * that follow, so two simultaneous requests can't both pass. Transaction-scoped: released on
 * commit or rollback. Call inside withTransaction().
 */
export async function lockUser(tx: Queryable, sub: string): Promise<void> {
  await tx.query("select pg_advisory_xact_lock($1, hashtext($2))", [USER_LOCK_NS, sub]);
}
