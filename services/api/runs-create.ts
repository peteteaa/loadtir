import type { RunsCreateRequest } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { createRun } from "@lt/shared/db/runs";
import { dataHandler } from "../lib/data";

export interface Deps {
  pool: () => Pool;
}
export const defaultDeps: Deps = { pool: () => getPool() };

export function makeHandler(deps: Deps) {
  return dataHandler(async (req: RunsCreateRequest) => {
    const { run, input } = await createRun(deps.pool(), req.caller, req.testId, { hasAuthToken: req.hasAuthToken === true });
    return { run, input };
  });
}

export const handler = makeHandler(defaultDeps);
