import { InvokeCommand, type LambdaClient } from "@aws-sdk/client-lambda";
import { AppError } from "./app-errors";
import type { DataResult } from "@lt/shared/contracts";

/** For in-VPC data Lambdas invoked directly. Expected failures become `{ok:false}`; the rest rethrow. */
export function dataHandler<I, O extends object>(fn: (input: I) => Promise<O>): (input: I) => Promise<DataResult<O>> {
  return async (input) => {
    try {
      return { ok: true, ...(await fn(input)) } as DataResult<O>;
    } catch (err) {
      if (err instanceof AppError) return { ok: false, status: err.status, error: err.message };
      throw err;
    }
  };
}

export async function invokeData<T>(lambda: LambdaClient, functionName: string, payload: unknown): Promise<DataResult<T>> {
  const res = await lambda.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(JSON.stringify(payload)),
    }),
  );
  if (res.FunctionError) throw new Error(`${functionName} failed: ${res.FunctionError}`);
  const text = res.Payload ? Buffer.from(res.Payload).toString("utf8") : "";
  return JSON.parse(text) as DataResult<T>;
}

export function unwrap<T extends object>(result: DataResult<T>): { ok: true } & T {
  if (!result.ok) throw new AppError(result.status, result.error);
  return result;
}
