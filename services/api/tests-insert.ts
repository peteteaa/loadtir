import type { TestsInsertRequest } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { insertTest } from "@lt/shared/db/tests";
import { dataHandler } from "../lib/data";

export interface Deps {
  pool: () => Pool;
}
export const defaultDeps: Deps = { pool: () => getPool() };

export function makeHandler(deps: Deps) {
  return dataHandler(async (req: TestsInsertRequest) => {
    const { test, planning } = await insertTest(deps.pool(), req.caller, req.targetId, req.goal);
    return { test, planning };
  });
}

export const handler = makeHandler(defaultDeps);
