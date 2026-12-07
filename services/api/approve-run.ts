import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import type { ApiDataInvoke, CleanupInput, EngineStep, RunsCreateRequest, RunsCreateResponse } from "@lt/shared/contracts";
import { apiHandler, notFoundRoute } from "../lib/http";
import { invokeData, unwrap } from "../lib/data";

export interface Deps {
  lambda: () => LambdaClient;
  sfn: () => SFNClient;
  env: () => NodeJS.ProcessEnv;
}

let lambdaClient: LambdaClient | undefined;
let sfnClient: SFNClient | undefined;
export const defaultDeps: Deps = {
  lambda: () => (lambdaClient ??= new LambdaClient({})),
  sfn: () => (sfnClient ??= new SFNClient({})),
  env: () => process.env,
};

function need(env: NodeJS.ProcessEnv, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
}

export function makeHandler(deps: Deps) {
  return apiHandler(async ({ caller, route, id }) => {
    if (route !== "POST /tests/{id}/runs") throw notFoundRoute();
    const env = deps.env();
    const lambda = deps.lambda();
    const request: RunsCreateRequest = { caller, testId: id ?? "" };
    const create: ApiDataInvoke = { action: "runs-create", request };
    const { run, input } = unwrap(
      await invokeData<Extract<RunsCreateResponse, { ok: true }>>(lambda, need(env, "API_FN"), create),
    );
    try {
      await deps.sfn().send(
        new StartExecutionCommand({
          stateMachineArn: need(env, "RUN_SM_ARN"),
          name: input.runId,
          input: JSON.stringify(input),
        }),
      );
    } catch (err) {
      if ((err as { name?: string })?.name !== "ExecutionAlreadyExists") {
        console.error(err);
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
