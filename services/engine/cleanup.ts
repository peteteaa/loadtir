import type { CleanupInput } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { failRun } from "@lt/shared/db/runs";
import { isUuid } from "../lib/app-errors";
import { userMessage } from "../lib/errors";

export interface Deps {
  pool: () => Pool;
}
export const defaultDeps: Deps = { pool: () => getPool() };

export function makeHandler(deps: Deps) {
  return async (input: CleanupInput): Promise<{ failed: boolean }> => {
    if (!isUuid(input?.runId)) return { failed: false };
    const failed = await failRun(deps.pool(), input.runId, userMessage(input.error, "run"));
    return { failed };
  };
}

export const handler = makeHandler(defaultDeps);
