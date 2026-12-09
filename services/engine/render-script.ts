import { DeleteObjectCommand, PutObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { runTimeoutSec, s3Keys, type RenderResult, type RunInput } from "@lt/shared/contracts";
import { getPool, type Pool } from "@lt/shared/db";
import { checkAuthToken, planNeedsToken } from "@lt/shared/plan";
import { getRunForRender, setRunStatus } from "@lt/shared/db/runs";
import { isUuid } from "../lib/app-errors";
import { renderScript } from "./render";

export type Presign = (client: S3Client, command: GetObjectCommand | PutObjectCommand, opts: { expiresIn: number }) => Promise<string>;

export interface Deps {
  pool: () => Pool;
  s3: () => S3Client;
  bucket: () => string;
  presign: Presign;
  now: () => number;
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
  presign: (client, command, opts) => getSignedUrl(client, command as never, opts),
  now: () => Date.now(),
};

function namedError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

async function readAuthToken(s3: S3Client, Bucket: string, runId: string): Promise<string> {
  const missing = () => namedError("AuthTokenMissing", "This run needs an auth token. Start it again and enter the token.");
  let text: string | undefined;
  try {
    const obj = await s3.send(new GetObjectCommand({ Bucket, Key: s3Keys.authToken(runId) }));
    text = await obj.Body?.transformToString();
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === "NoSuchKey" || name === "NotFound") throw missing();
    throw e;
  }
  let token: unknown;
  try {
    token = (JSON.parse(text ?? "") as { token?: unknown })?.token;
  } catch {
    throw missing();
  }
  if (checkAuthToken(token) !== null) throw missing();
  return token as string;
}

export function makeHandler(deps: Deps) {
  return async (input: RunInput): Promise<RenderResult> => {
    const { runId } = input;
    if (!isUuid(runId)) throw namedError("RunNotRunnable", "Invalid run id");
    const pool = deps.pool();
    const run = await getRunForRender(pool, runId);
    if (run.status !== "queued" && run.status !== "running") {
      throw namedError("RunNotRunnable", `This run can't be started (status: ${run.status})`);
    }
    await setRunStatus(pool, runId, "running");

    const s3 = deps.s3();
    const Bucket = deps.bucket();
    const authToken = planNeedsToken(run.plan) ? await readAuthToken(s3, Bucket, runId) : undefined;
    // The rendered script holds the token: it is never logged and only goes to the private bucket.
    const rendered = renderScript(run.plan, run.target, { authToken });
    const timeoutSec = runTimeoutSec(rendered.durationSec);

    // Presigned URLs are signed with the role's temporary credentials: they stop working when those expire.
    const creds = await s3.config.credentials();
    if (creds.expiration && creds.expiration.getTime() < deps.now() + timeoutSec * 1000) {
      throw namedError(
        "SigningCredentialsExpireTooSoon",
        "The run's signing credentials expire before the run could finish. Try again.",
      );
    }

    await s3.send(
      new PutObjectCommand({
        Bucket,
        Key: s3Keys.script(runId),
        Body: rendered.script,
        ContentType: "application/javascript",
        ServerSideEncryption: "AES256",
      }),
    );
    const scriptUrl = await deps.presign(s3, new GetObjectCommand({ Bucket, Key: s3Keys.script(runId) }), { expiresIn: timeoutSec });
    const shards = [];
    for (let index = 0; index < rendered.shards; index++) {
      // No ContentType here: the runner's curl sends its own, which must not be part of the signature.
      const summaryUrl = await deps.presign(
        s3,
        new PutObjectCommand({ Bucket, Key: s3Keys.shardSummary(runId, index) }),
        { expiresIn: timeoutSec },
      );
      shards.push({ index, scriptUrl, summaryUrl });
    }
    // Last, so a retry of this step after a failure above can still read the token.
    if (authToken !== undefined) {
      // The script now holds the token; drop the original. Best effort: cleanup and mark-complete retry it.
      await s3.send(new DeleteObjectCommand({ Bucket, Key: s3Keys.authToken(runId) })).catch((e) => {
        console.error("couldn't delete the auth token object", (e as Error)?.name);
      });
    }
    return { durationSec: rendered.durationSec, timeoutSec, plan: run.plan, goal: run.goal, shards };
  };
}

export const handler = makeHandler(defaultDeps);
