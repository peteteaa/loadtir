import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { s3Keys, type MergeInput, type MergeResult } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { getRunForRender, saveResults, setRunStatus } from "@lt/shared/db/runs";
import { isUuid } from "../lib/app-errors";
import { mergeRun } from "./merge";

const MAX_SUMMARY_BYTES = 1024 * 1024;

export interface Deps {
  pool: () => Pool;
  s3: () => S3Client;
  bucket: () => string;
}

let s3Client: S3Client | undefined;
export const defaultDeps: Deps = {
  pool: () => getPool(),
  s3: () => (s3Client ??= new S3Client({})),
  bucket: () => {
    const b = process.env.DATA_BUCKET;
    if (!b) throw new Error("missing env DATA_BUCKET");
    return b;
  },
};

function namedError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

function listShards(indexes: number[]): string {
  const nums = indexes.map((i) => i + 1);
  if (nums.length === 1) return `Shard ${nums[0]}`;
  return `Shards ${nums.slice(0, -1).join(", ")} and ${nums[nums.length - 1]}`;
}

async function readSummary(s3: S3Client, Bucket: string, key: string): Promise<unknown> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
    if (res.ContentLength !== undefined && res.ContentLength > MAX_SUMMARY_BYTES) return undefined;
    const bytes = await res.Body!.transformToByteArray();
    if (bytes.length > MAX_SUMMARY_BYTES) return undefined;
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (err) {
    if ((err as { name?: string })?.name !== "NoSuchKey") console.warn("shard summary unreadable", key, (err as Error)?.message);
    return undefined;
  }
}

export function makeHandler(deps: Deps) {
  return async (input: MergeInput): Promise<MergeResult> => {
    const { runId } = input;
    if (!isUuid(runId)) throw namedError("RunNotRunnable", "Invalid run id");
    const pool = deps.pool();
    await setRunStatus(pool, runId, "merging");
    const run = await getRunForRender(pool, runId);
    const s3 = deps.s3();
    const Bucket = deps.bucket();
    const summaries: unknown[] = [];
    for (let i = 0; i < input.render.shards.length; i++) {
      summaries.push(await readSummary(s3, Bucket, s3Keys.shardSummary(runId, i)));
    }
    const { counts, result } = mergeRun(run.plan, summaries);
    if (result.missingShards.length) {
      throw namedError("ShardsMissing", `${listShards(result.missingShards)} didn't report results`);
    }
    await saveResults(pool, runId, counts, result);
    return result;
  };
}

export const handler = makeHandler(defaultDeps);
