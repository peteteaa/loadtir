import type { MarkCompleteInput } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { completeRun } from "@lt/shared/db/runs";
import { isUuid } from "../lib/app-errors";

export interface Deps {
  pool: () => Pool;
}
export const defaultDeps: Deps = { pool: () => getPool() };

export function makeHandler(deps: Deps) {
  return async (input: MarkCompleteInput): Promise<{ runId: string }> => {
    if (!isUuid(input.runId)) throw new Error("invalid run id");
    await completeRun(deps.pool(), input.runId, input.report);
    return { runId: input.runId };
  };
}

export const handler = makeHandler(defaultDeps);
