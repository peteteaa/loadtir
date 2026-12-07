/** Test helpers (not bundled into any Lambda). */
import type { APIGatewayProxyEvent } from "aws-lambda";

export function apiEvent(opts: {
  method: string;
  resource: string;
  id?: string;
  sub?: string | null;
  email?: string;
  body?: unknown;
  rawBody?: string;
  base64?: boolean;
  headers?: Record<string, string>;
}): APIGatewayProxyEvent {
  const raw = opts.rawBody ?? (opts.body === undefined ? null : JSON.stringify(opts.body));
  return {
    httpMethod: opts.method,
    resource: opts.resource,
    path: opts.resource,
    pathParameters: opts.id ? { id: opts.id } : null,
    headers: opts.headers ?? {},
    body: raw !== null && opts.base64 ? Buffer.from(raw).toString("base64") : raw,
    isBase64Encoded: !!opts.base64,
    requestContext: {
      authorizer: opts.sub === null ? undefined : { claims: { sub: opts.sub ?? "alice-sub", email: opts.email ?? "alice@example.com" } },
    },
  } as unknown as APIGatewayProxyEvent;
}

export interface Sent {
  name: string;
  input: Record<string, any>;
}

/** A client whose send() records commands and answers via `respond`. */
export function fakeClient<T = unknown>(respond: (name: string, input: Record<string, any>) => T | Promise<T>) {
  const sent: Sent[] = [];
  const client = {
    sent,
    async send(cmd: { constructor: { name: string }; input: Record<string, any> }) {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      return respond(cmd.constructor.name, cmd.input);
    },
  };
  return client;
}

/** Fake LambdaClient: routes RequestResponse invokes to `fns[FunctionName]`. */
export function fakeLambda(fns: Record<string, (payload: any) => unknown | Promise<unknown>>) {
  return fakeClient(async (_name, input) => {
    const fn = fns[input.FunctionName];
    if (!fn) throw new Error(`no fake for ${input.FunctionName}`);
    const payload = JSON.parse(Buffer.from(input.Payload).toString("utf8"));
    const out = await fn(payload);
    if (input.InvocationType === "Event") return { StatusCode: 202 };
    return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(out)) };
  });
}
