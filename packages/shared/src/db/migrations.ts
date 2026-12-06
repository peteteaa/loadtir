import type { Pool } from "./pool";

/**
 * Ordered, append-only. Never edit a migration that has shipped; add a new one.
 * Kept as TS strings rather than .sql files so the migrate Lambda bundle needs no file copying.
 */
export const MIGRATIONS: ReadonlyArray<{ id: string; sql: string }> = [
  {
    id: "001_init",
    sql: /* sql */ `
      create table targets (
        id          uuid primary key default gen_random_uuid(),
        owner_sub   text not null,
        owner_email text,
        name        text not null check (length(name) between 1 and 100),
        kind        text not null check (kind in ('rest', 'mcp')),
        base_url    text not null,
        spec_url    text,
        created_at  timestamptz not null default now()
      );
      create index targets_owner_idx on targets (owner_sub, created_at desc);

      create table tests (
        id            uuid primary key default gen_random_uuid(),
        owner_sub     text not null,
        target_id     uuid not null references targets (id) on delete cascade,
        goal          text not null check (length(goal) between 1 and 2000),
        status        text not null default 'planning' check (status in ('planning', 'plan_ready', 'plan_failed')),
        plan          jsonb,
        plan_source   text check (plan_source in ('ai', 'user')),
        plan_error    text,
        discovery_key text,
        created_at    timestamptz not null default now(),
        updated_at    timestamptz not null default now()
      );
      create index tests_owner_idx on tests (owner_sub, created_at desc);

      create table runs (
        id           uuid primary key default gen_random_uuid(),
        test_id      uuid not null references tests (id) on delete cascade,
        owner_sub    text not null,
        plan         jsonb not null,
        status       text not null default 'queued'
                     check (status in ('queued', 'running', 'merging', 'reporting', 'completed', 'failed')),
        error        text,
        report_md    text,
        report_error text,
        totals       jsonb,
        created_at   timestamptz not null default now(),
        started_at   timestamptz,
        finished_at  timestamptz
      );
      create index runs_test_idx on runs (test_id, created_at desc);
      create index runs_owner_created_idx on runs (owner_sub, created_at);
      create index runs_owner_active_idx on runs (owner_sub)
        where status in ('queued', 'running', 'merging', 'reporting');

      -- bucket is an index into BUCKET_BOUNDS_MS (packages/shared/src/histogram.ts); 18 = +Inf.
      create table run_histograms (
        run_id  uuid not null references runs (id) on delete cascade,
        step_id text not null,
        bucket  smallint not null check (bucket between 0 and 18),
        count   bigint not null check (count >= 0),
        primary key (run_id, step_id, bucket)
      );

      create table run_endpoint_stats (
        run_id   uuid not null references runs (id) on delete cascade,
        step_id  text not null,
        label    text not null,
        requests bigint not null,
        errors   bigint not null,
        rps      double precision not null,
        p50_ms   double precision,
        p95_ms   double precision,
        p99_ms   double precision,
        primary key (run_id, step_id)
      );
    `,
  },
];

// Arbitrary constant; serializes concurrent migrate calls (two deploys at once).
const LOCK_KEY = 0x4c54_0001;

/** Applies pending migrations, each in its own transaction. Returns the ids it applied. */
export async function migrate(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(
      "create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now())",
    );
    const { rows } = await client.query<{ id: string }>("select id from schema_migrations");
    const done = new Set(rows.map((r) => r.id));
    const applied: string[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      try {
        await client.query("begin");
        await client.query(m.sql);
        await client.query("insert into schema_migrations (id) values ($1)", [m.id]);
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => {});
        throw new Error(`migration ${m.id} failed: ${(err as Error).message}`, { cause: err });
      }
      applied.push(m.id);
    }
    return applied;
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    client.release();
  }
}
