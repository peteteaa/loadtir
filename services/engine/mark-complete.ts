import type { MarkCompleteInput, ReportResult } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { completeRun } from "@lt/shared/db/runs";
import { isUuid } from "../lib/app-errors";
import { reportErrorMessage } from "../lib/errors";
import type { S3Client } from "@aws-sdk/client-s3";
import { defaultBucket, defaultS3, deleteRunSecrets } from "./run-objects";

export interface Deps {
  pool: () => Pool;
  s3: () => S3Client;
  bucket: () => string;
}
export const defaultDeps: Deps = { pool: () => getPool(), s3: defaultS3, bucket: defaultBucket };

export function makeHandler(deps: Deps) {
  return async (input: MarkCompleteInput): Promise<{ runId: string }> => {
    if (!isUuid(input.runId)) throw new Error("invalid run id");
    // A failed report arrives as the raw Step Functions error; store only a readable message.
    const report: ReportResult | undefined =
      input.report && "error" in input.report
        ? { error: { Error: input.report.error.Error, Cause: reportErrorMessage(input.report.error) } }
        : input.report;
    await completeRun(deps.pool(), input.runId, report);
    // The script holds the run's auth token; nothing after this reads it (merge reads shard summaries).
    try {
      await deleteRunSecrets(deps.s3(), deps.bucket(), input.runId);
    } catch (e) {
      console.error("couldn't delete run objects", (e as Error)?.name);
    }
    return { runId: input.runId };
  };
}

export const handler = makeHandler(defaultDeps);
