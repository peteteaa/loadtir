import type { MarkPlanFailedInput } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { markPlanFailed } from "@lt/shared/db/tests";
import { isUuid } from "../lib/app-errors";
import { userMessage } from "../lib/errors";

export interface Deps {
  pool: () => Pool;
}
export const defaultDeps: Deps = { pool: () => getPool() };

export function makeHandler(deps: Deps) {
  return async (input: MarkPlanFailedInput): Promise<{ failed: boolean }> => {
    if (!isUuid(input?.testId)) return { failed: false };
    const failed = await markPlanFailed(deps.pool(), input.testId, userMessage(input.error, "plan"));
    return { failed };
  };
}

export const handler = makeHandler(defaultDeps);
