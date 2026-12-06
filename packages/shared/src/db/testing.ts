/**
 * A throwaway Postgres for tests: embedded-postgres (real Postgres 17 binaries from npm,
 * no Docker), a fresh data dir, a free port, migrations applied. Test-only; never bundled.
 */
import EmbeddedPostgres from "embedded-postgres";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool, type Pool } from "./pool";
import { migrate } from "./migrations";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

export interface TestDb {
  pool: Pool;
  /** Empties every table, keeping the schema. Call between tests. */
  reset(): Promise<void>;
  stop(): Promise<void>;
}

export async function startTestDb(): Promise<TestDb> {
  const dir = await mkdtemp(join(tmpdir(), "lt-pg-"));
  const port = await freePort();
  const pg = new EmbeddedPostgres({
    databaseDir: dir,
    port,
    user: "postgres",
    password: "postgres",
    persistent: false,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: () => {},
    onError: () => {},
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("lt");
  const pool = createPool({ host: "127.0.0.1", port, user: "postgres", password: "postgres", database: "lt", max: 4 });
  await migrate(pool);
  return {
    pool,
    async reset() {
      await pool.query("truncate run_endpoint_stats, run_histograms, runs, tests, targets cascade");
    },
    async stop() {
      await pool.end();
      await pg.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
