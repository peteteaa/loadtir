import pg from "pg";

// int8 (counts, sums) as numbers. Every count here is far below 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;
/** Anything with query(): a Pool or a client inside a transaction. */
export type Queryable = Pick<pg.Pool, "query">;

/**
 * Connection settings from the Lambda environment. CloudFormation injects DB_PASSWORD from
 * Secrets Manager at deploy time (see PLAN.md, change 2), so there is no runtime secret fetch.
 * TLS is verified against the RDS CA, which the Lambda Node runtime ships at
 * /var/runtime/ca-cert.pem and loads when NODE_EXTRA_CA_CERTS points at it (set in CDK).
 * DB_SSL=disable is for local Postgres only.
 */
export function dbConfigFromEnv(env: NodeJS.ProcessEnv = process.env): pg.PoolConfig {
  // Values are typed into the Lambda console by hand, so stray spaces happen. Trim everything
  // except the password (a space there could be deliberate).
  const need = (k: string, trim = true) => {
    const raw = env[k];
    const v = trim ? raw?.trim() : raw;
    if (!v) throw new Error(`missing env ${k}`);
    return v;
  };
  const port = Number(env.DB_PORT?.trim() || 5432);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`invalid env DB_PORT`);
  return {
    host: need("DB_HOST"),
    port,
    database: need("DB_NAME"),
    user: need("DB_USER"),
    password: need("DB_PASSWORD", false),
    ssl: env.DB_SSL === "disable" ? false : { rejectUnauthorized: true },
    // One Lambda container handles one request at a time.
    max: 2,
    idleTimeoutMillis: 60_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
  };
}

let shared: pg.Pool | undefined;

/** The container-wide pool, created on first use so cold starts that don't touch the DB stay cheap. */
export function getPool(): pg.Pool {
  shared ??= createPool(dbConfigFromEnv());
  return shared;
}

/**
 * An idle client whose connection the server closes (RDS restart, failover, idle timeout)
 * makes the pool emit "error". Unhandled, that kills the process; the pool has already
 * discarded the client, so logging is all that's needed.
 */
export function createPool(config: pg.PoolConfig): pg.Pool {
  const pool = new pg.Pool(config);
  pool.on("error", (err) => {
    console.warn(JSON.stringify({ msg: "idle db client error", error: err.message }));
  });
  return pool;
}

export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
