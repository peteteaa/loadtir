import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import type { CreateRunBody } from "@lt/shared/api";
import { s3Keys, type ApiDataInvoke, type CleanupInput, type EngineStep, type RunsCreateRequest, type RunsCreateResponse } from "@lt/shared/contracts";
import { checkAuthToken } from "@lt/shared/plan";
import { AppError } from "../lib/app-errors";
import { apiHandler, notFoundRoute } from "../lib/http";
import { invokeData, unwrap } from "../lib/data";

export interface Deps {
  lambda: () => LambdaClient;
  sfn: () => SFNClient;
  s3: () => S3Client;
  env: () => NodeJS.ProcessEnv;
}

let lambdaClient: LambdaClient | undefined;
let sfnClient: SFNClient | undefined;
let s3Client: S3Client | undefined;
export const defaultDeps: Deps = {
  lambda: () => (lambdaClient ??= new LambdaClient({})),
  sfn: () => (sfnClient ??= new SFNClient({})),
  s3: () => (s3Client ??= new S3Client({})),
  env: () => process.env,
};

function need(env: NodeJS.ProcessEnv, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
}

export function makeHandler(deps: Deps) {
  return apiHandler(async ({ caller, route, id, body }) => {
    if (route !== "POST /tests/{id}/runs") throw notFoundRoute();
    const env = deps.env();
    const lambda = deps.lambda();
    // The token is only ever held in these locals: never logged, never in the SFN input.
    const reqBody = (body ?? {}) as CreateRunBody;
    if (typeof reqBody !== "object" || Array.isArray(reqBody)) throw new AppError(400, "Invalid request body");
    const authToken = reqBody.authToken;
    if (authToken !== undefined) {
      const problem = checkAuthToken(authToken);
      if (problem) throw new AppError(400, problem);
    }
    const request: RunsCreateRequest = { caller, testId: id ?? "", hasAuthToken: authToken !== undefined };
    const create: ApiDataInvoke = { action: "runs-create", request };
    const { run, input } = unwrap(
      await invokeData<Extract<RunsCreateResponse, { ok: true }>>(lambda, need(env, "API_FN"), create),
    );
    try {
      if (authToken !== undefined) {
        await deps.s3().send(
          new PutObjectCommand({
            Bucket: need(env, "DATA_BUCKET"),
            Key: s3Keys.authToken(input.runId),
            Body: JSON.stringify({ token: authToken }),
            ContentType: "application/json",
            ServerSideEncryption: "AES256",
          }),
        );
      }
      await deps.sfn().send(
        new StartExecutionCommand({
          stateMachineArn: need(env, "RUN_SM_ARN"),
          name: input.runId,
          input: JSON.stringify(input),
        }),
      );
    } catch (err) {
      if ((err as { name?: string })?.name !== "ExecutionAlreadyExists") {
        // Log only the error's name and message, never a request or its body.
        console.error((err as Error)?.name, (err as Error)?.message);
        const cleanupInput: CleanupInput = {
          runId: input.runId,
          error: { Error: "StartExecutionFailed", Cause: "Couldn't start the run. Try again." },
        };
        const failed: EngineStep = { step: "cleanup", input: cleanupInput };
        await lambda
          .send(
            new InvokeCommand({
              FunctionName: need(env, "ENGINE_FN"),
              InvocationType: "Event",
              Payload: Buffer.from(JSON.stringify(failed)),
            }),
          )
          .catch((e) => console.error(e));
        throw err;
      }
    }
    return { status: 202, body: run };
  });
}

export const handler = makeHandler(defaultDeps);
