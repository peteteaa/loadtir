import type { ApiError } from "@lt/shared/api";

export class ApiRequestError extends Error {
  readonly status: number;
  readonly error: string;
  readonly details: string[];
  constructor(status: number, body: ApiError) {
    super(body.error);
    this.name = "ApiRequestError";
    this.status = status;
    this.error = body.error;
    this.details = body.details ?? [];
  }
}

export function toErrorInfo(e: unknown): { message: string; details: string[] } {
  if (e instanceof ApiRequestError) return { message: e.error, details: e.details };
  return { message: e instanceof Error ? e.message : String(e), details: [] };
}
