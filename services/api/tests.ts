import type { UpdatePlanBody } from "@lt/shared/api";
import { getPool, type Pool } from "@lt/shared/db";
import { deleteTest, getTest, listTests, updatePlan } from "@lt/shared/db/tests";
import { AppError } from "../lib/app-errors";
import { apiHandler, notFoundRoute } from "../lib/http";

export interface Deps {
  pool: () => Pool;
}
export const defaultDeps: Deps = { pool: () => getPool() };

export function makeHandler(deps: Deps) {
  return apiHandler(async ({ caller, route, id, body }) => {
    const pool = deps.pool();
    switch (route) {
      case "GET /tests":
        return { status: 200, body: { tests: await listTests(pool, caller) } };
      case "GET /tests/{id}":
        return { status: 200, body: await getTest(pool, caller, id ?? "") };
      case "DELETE /tests/{id}":
        await deleteTest(pool, caller, id ?? "");
        return { status: 204 };
      case "PUT /tests/{id}/plan": {
        if (!body || typeof body !== "object" || !("plan" in body)) throw new AppError(400, "plan: required");
        return { status: 200, body: await updatePlan(pool, caller, id ?? "", (body as UpdatePlanBody).plan) };
      }
      default:
        throw notFoundRoute();
    }
  });
}

export const handler = makeHandler(defaultDeps);
