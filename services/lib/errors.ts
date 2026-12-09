import type { SfnError } from "@lt/shared/contracts";

const USER_SAFE = new Set([
  "ShardsMissing",
  "SigningCredentialsExpireTooSoon",
  "RunNotRunnable",
  "PlanInvalid",
  "DiscoveryFailed",
  "LlmNotConfigured",
  "LlmError",
  "StartExecutionFailed",
  "AuthTokenMissing",
]);

const BACKSTOP: Record<string, { run: string; plan: string }> = {
  FAILED: { run: "The run failed", plan: "Planning failed" },
  TIMED_OUT: { run: "The run timed out", plan: "Planning timed out" },
  ABORTED: { run: "The run was stopped", plan: "Planning was stopped" },
};

function lambdaMessage(cause: string): string {
  try {
    const parsed = JSON.parse(cause) as { errorMessage?: unknown };
    if (typeof parsed?.errorMessage === "string") return parsed.errorMessage;
  } catch {
    // plain-string Cause
  }
  return cause;
}

/**
 * The reporter's Catch error → a short message for the run page. Never the raw Cause: for a Lambda
 * error it is the whole payload, stack trace and file paths included.
 */
export function reportErrorMessage(err: SfnError): string {
  const name = String(err?.Error ?? "");
  const cause = String(err?.Cause ?? "");
  // Our own LlmError messages are written for users (quota, timeout, cut off, …).
  if (name === "LlmError" || name === "LlmNotConfigured") return lambdaMessage(cause).slice(0, 300);
  if (name === "States.Timeout" || /timed ?out/i.test(name)) return "The AI took too long to write the report";
  const label = name.replace(/[^\w.:-]/g, "").slice(0, 80) || "unknown error";
  return `The report step failed (${label})`;
}

/** A Step Functions error → a short message that is safe to show the user. Never echoes ECS task JSON. */
export function userMessage(err: SfnError, kind: "run" | "plan"): string {
  console.log(JSON.stringify({ msg: "step function error", kind, error: err }));
  const name = String(err?.Error ?? "");
  const cause = String(err?.Cause ?? "");
  if (name === "States.Timeout") return kind === "run" ? "The run timed out" : "Planning timed out";
  if (name === "States.TaskFailed" || /^ecs\b|\becs\./i.test(name) || name.startsWith("Ecs")) {
    return "A load generator task failed";
  }
  if (USER_SAFE.has(name)) return lambdaMessage(cause).slice(0, 500);
  const backstop = BACKSTOP[name];
  if (backstop) return backstop[kind];
  const label = name.replace(/[^\w.:-]/g, "").slice(0, 80) || "unknown";
  return kind === "run" ? `The run failed (${label})` : `Planning failed (${label})`;
}
