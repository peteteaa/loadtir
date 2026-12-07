import type { SavePlanInput } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { savePlan } from "@lt/shared/db/tests";
import { isUuid } from "../lib/app-errors";
import { validatePlan } from "@lt/shared/plan";

export interface Deps {
  pool: () => Pool;
}
export const defaultDeps: Deps = { pool: () => getPool() };

export function makeHandler(deps: Deps) {
  return async (input: SavePlanInput): Promise<{ saved: boolean }> => {
    if (!isUuid(input.testId)) throw new Error("invalid test id");
    const v = validatePlan(input.planner?.plan, { targetKind: input.target.kind });
    if (!v.ok) {
      const e = new Error(`The generated plan was invalid: ${v.errors.slice(0, 3).join("; ")}`);
      e.name = "PlanInvalid";
      throw e;
    }
    const saved = await savePlan(deps.pool(), input.testId, v.plan, input.discovery.discoveryKey);
    return { saved };
  };
}

export const handler = makeHandler(defaultDeps);
