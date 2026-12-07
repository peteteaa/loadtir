import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { validateGoal, type CreateTestBody } from "@lt/shared/api";
import type { ApiDataInvoke, EngineStep, MarkPlanFailedInput, TestsInsertRequest, TestsInsertResponse } from "@lt/shared/contracts";
import { AppError } from "../lib/app-errors";
import { apiHandler, notFoundRoute } from "../lib/http";
import { invokeData, unwrap } from "../lib/data";
import { verifyTurnstile } from "../lib/turnstile";

export interface Deps {
  lambda: () => LambdaClient;
  sfn: () => SFNClient;
  verifyTurnstile: (token: unknown, secret: string) => Promise<boolean>;
  env: () => NodeJS.ProcessEnv;
}

let lambdaClient: LambdaClient | undefined;
let sfnClient: SFNClient | undefined;
export const defaultDeps: Deps = {
  lambda: () => (lambdaClient ??= new LambdaClient({})),
  sfn: () => (sfnClient ??= new SFNClient({})),
  verifyTurnstile: (t, s) => verifyTurnstile(t, s),
  env: () => process.env,
};

function need(env: NodeJS.ProcessEnv, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
}

export function makeHandler(deps: Deps) {
  return apiHandler(async ({ caller, route, body }) => {
    if (route !== "POST /tests") throw notFoundRoute();
    const b = (body ?? {}) as Partial<CreateTestBody>;
    const goal = validateGoal(b.goal);
    if (!goal.ok) throw new AppError(400, "Invalid test", goal.errors);
    if (typeof b.targetId !== "string" || !b.targetId) throw new AppError(400, "Invalid test", ["targetId: required"]);

    const env = deps.env();
    if (!(await deps.verifyTurnstile(b.turnstileToken, need(env, "TURNSTILE_SECRET")))) {
      throw new AppError(403, "Turnstile check failed");
    }

    const lambda = deps.lambda();
    const request: TestsInsertRequest = { caller, targetId: b.targetId, goal: goal.value };
    const insert: ApiDataInvoke = { action: "tests-insert", request };
    const { test, planning } = unwrap(
      await invokeData<Extract<TestsInsertResponse, { ok: true }>>(lambda, need(env, "API_FN"), insert),
    );

    try {
      await deps.sfn().send(
        new StartExecutionCommand({
          stateMachineArn: need(env, "PLANNING_SM_ARN"),
          name: planning.testId,
          input: JSON.stringify(planning),
        }),
      );
    } catch (err) {
      if ((err as { name?: string })?.name !== "ExecutionAlreadyExists") {
        console.error(err);
        const input: MarkPlanFailedInput = {
          testId: planning.testId,
          error: { Error: "StartExecutionFailed", Cause: "Couldn't start planning. Try again." },
        };
        const failed: EngineStep = { step: "mark-plan-failed", input };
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
    return { status: 202, body: test };
  });
}

export const handler = makeHandler(defaultDeps);
