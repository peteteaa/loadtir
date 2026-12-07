import { getPool, type Pool } from "@lt/shared/db";
import { getRun, getRunResults } from "@lt/shared/db/runs";
import { apiHandler, notFoundRoute } from "../lib/http";

export interface Deps {
  pool: () => Pool;
}
export const defaultDeps: Deps = { pool: () => getPool() };

export function makeHandler(deps: Deps) {
  return apiHandler(async ({ caller, route, id }) => {
    const pool = deps.pool();
    switch (route) {
      case "GET /runs/{id}":
        return { status: 200, body: await getRun(pool, caller, id ?? "") };
      case "GET /runs/{id}/results":
        return { status: 200, body: await getRunResults(pool, caller, id ?? "") };
      default:
        throw notFoundRoute();
    }
  });
}

export const handler = makeHandler(defaultDeps);
