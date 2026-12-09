import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { s3Keys } from "@lt/shared/contracts";

let s3Client: S3Client | undefined;
export const defaultS3 = () => (s3Client ??= new S3Client({}));
export const defaultBucket = () => {
  const b = process.env.DATA_BUCKET;
  if (!b) throw new Error("missing env DATA_BUCKET");
  return b;
};

/**
 * Best-effort delete of a run's rendered script and auth token object: the script holds the token,
 * so neither should outlive the run. Failures are logged (name only) and never thrown.
 */
export async function deleteRunSecrets(s3: S3Client, Bucket: string, runId: string): Promise<void> {
  for (const Key of [s3Keys.script(runId), s3Keys.authToken(runId)]) {
    try {
      await s3.send(new DeleteObjectCommand({ Bucket, Key }));
    } catch (e) {
      console.error("couldn't delete run object", Key, (e as Error)?.name);
    }
  }
}
