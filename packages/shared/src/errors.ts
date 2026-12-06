/**
 * An expected failure with an HTTP status. API handlers turn it into an ApiError response;
 * in-VPC data Lambdas turn it into a DataResult { ok: false }. Anything else is a 500.
 */
export class AppError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429,
    message: string,
    readonly details?: string[],
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const notFound = (what: string) => new AppError(404, `${what} not found`);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ids come from URL paths; reject garbage before Postgres turns it into a 500. */
export const isUuid = (s: unknown): s is string => typeof s === "string" && UUID.test(s);
