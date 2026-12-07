import { validateCreateTarget } from "@lt/shared/api";
import { getPool, type Pool } from "@lt/shared/db";
import { AppError } from "../lib/app-errors";
import { createTarget, deleteTarget, getTarget, listTargets } from "@lt/shared/db/targets";
import { apiHandler, notFoundRoute } from "../lib/http";

export interface Deps {
  pool: () => Pool;
}
export const defaultDeps: Deps = { pool: () => getPool() };

export function makeHandler(deps: Deps) {
  return apiHandler(async ({ caller, route, id, body }) => {
    const pool = deps.pool();
    switch (route) {
      case "GET /targets":
        return { status: 200, body: { targets: await listTargets(pool, caller) } };
      case "POST /targets": {
        const v = validateCreateTarget(body);
        if (!v.ok) throw new AppError(400, "Invalid target", v.errors);
        return { status: 201, body: await createTarget(pool, caller, v.value) };
      }
      case "GET /targets/{id}":
        return { status: 200, body: await getTarget(pool, caller, id ?? "") };
      case "DELETE /targets/{id}":
        await deleteTarget(pool, caller, id ?? "");
        return { status: 204 };
      default:
        throw notFoundRoute();
    }
  });
}

export const handler = makeHandler(defaultDeps);
