/** Named errors: Lambda errorType = error.name, which the state machine's Retry/Catch match on. */
export function namedError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}
export const discoveryFailed = (message: string) => namedError("DiscoveryFailed", message);
export const planInvalid = (message: string) => namedError("PlanInvalid", message);
