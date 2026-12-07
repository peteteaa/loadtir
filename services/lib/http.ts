import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { AppError } from "./app-errors";
import type { ApiError } from "@lt/shared/api";
import type { Caller } from "@lt/shared/contracts";

export const MAX_BODY_BYTES = 64 * 1024;

export interface ApiRequest {
  caller: Caller;
  /** `${httpMethod} ${resource}` */
  route: string;
  id: string | undefined;
  /** Parsed JSON body, or undefined if there is none. */
  body: unknown;
}

/** A handler returns `{status, body}`; 204 sends an empty body. */
export interface ApiResponse {
  status: number;
  body?: unknown;
}

function header(event: APIGatewayProxyEvent, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(event.headers ?? {})) {
    if (k.toLowerCase() === lower && typeof v === "string") return v;
  }
  return undefined;
}

function corsHeaders(event: APIGatewayProxyEvent, env: NodeJS.ProcessEnv): Record<string, string> {
  const allowed = (env.CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const origin = header(event, "origin");
  if (origin && allowed.includes(origin)) return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  return {};
}

function parseBody(event: APIGatewayProxyEvent): unknown {
  if (event.body == null || event.body === "") return undefined;
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) throw new AppError(400, "Request body too large");
  try {
    return JSON.parse(raw);
  } catch {
    throw new AppError(400, "Invalid JSON body");
  }
}

export function apiHandler(
  fn: (req: ApiRequest) => Promise<ApiResponse>,
  env: NodeJS.ProcessEnv = process.env,
): (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult> {
  return async (event) => {
    const base: Record<string, string> = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(event, env),
    };
    const respond = (status: number, body?: unknown): APIGatewayProxyResult => ({
      statusCode: status,
      headers: base,
      body: status === 204 || body === undefined ? "" : JSON.stringify(body),
    });
    try {
      const claims = event.requestContext?.authorizer?.claims as Record<string, unknown> | undefined;
      const sub = claims?.sub;
      if (typeof sub !== "string" || !sub) return respond(401, { error: "Unauthorized" } satisfies ApiError);
      const email = typeof claims?.email === "string" ? claims.email : null;
      const body = parseBody(event);
      const res = await fn({
        caller: { sub, email },
        route: `${event.httpMethod} ${event.resource}`,
        id: event.pathParameters?.id,
        body,
      });
      return respond(res.status, res.body);
    } catch (err) {
      if (err instanceof AppError) {
        const body: ApiError = { error: err.message };
        if (err.details) body.details = err.details;
        return respond(err.status, body);
      }
      console.error(err);
      return respond(500, { error: "Internal error" } satisfies ApiError);
    }
  };
}

export const notFoundRoute = () => new AppError(404, "Not found");
