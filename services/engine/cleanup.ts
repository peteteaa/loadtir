import type { CleanupInput } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { failRun } from "@lt/shared/db/runs";
import { isUuid } from "../lib/app-errors";
import { userMessage } from "../lib/errors";
import type { S3Client } from "@aws-sdk/client-s3";
import { defaultBucket, defaultS3, deleteRunSecrets } from "./run-objects";

export interface Deps {
  pool: () => Pool;
  s3: () => S3Client;
  bucket: () => string;
}
export const defaultDeps: Deps = { pool: () => getPool(), s3: defaultS3, bucket: defaultBucket };

export function makeHandler(deps: Deps) {
  return async (input: CleanupInput): Promise<{ failed: boolean }> => {
    if (!isUuid(input?.runId)) return { failed: false };
    // The script holds the run's auth token, so it goes whether or not the run was still active.
    try {
      await deleteRunSecrets(deps.s3(), deps.bucket(), input.runId);
    } catch (e) {
      console.error("couldn't delete run objects", (e as Error)?.name);
    }
    const failed = await failRun(deps.pool(), input.runId, userMessage(input.error, "run"));
    return { failed };
  };
}

export const handler = makeHandler(defaultDeps);
