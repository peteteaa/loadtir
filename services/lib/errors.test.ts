import { beforeEach, describe, expect, it, vi } from "vitest";
import { reportErrorMessage, userMessage } from "./errors";

describe("reportErrorMessage", () => {
  const lambdaCause = (errorType: string, errorMessage: string) =>
    JSON.stringify({ errorType, errorMessage, trace: ["LlmError: x", "    at r (/Users/someone/loadtester/packages/shared/src/llm.ts:120:13)"] });

  it("keeps our LlmError message and drops the stack trace", () => {
    const msg = reportErrorMessage({ Error: "LlmError", Cause: lambdaCause("LlmError", "The AI's free daily quota is used up (it resets at midnight Pacific time)") });
    expect(msg).toBe("The AI's free daily quota is used up (it resets at midnight Pacific time)");
    expect(msg).not.toMatch(/trace|\/Users|llm\.ts/);
  });
  it("timeouts read as a slow AI", () => {
    expect(reportErrorMessage({ Error: "Sandbox.Timedout", Cause: '{"errorMessage":"Task timed out after 120.00 seconds"}' })).toBe("The AI took too long to write the report");
    expect(reportErrorMessage({ Error: "States.Timeout", Cause: "" })).toBe("The AI took too long to write the report");
  });
  it("anything else shows only a sanitized error name, never the Cause", () => {
    const msg = reportErrorMessage({ Error: "TypeError", Cause: lambdaCause("TypeError", "secret internals at /var/task/index.js") });
    expect(msg).toBe("The report step failed (TypeError)");
    expect(reportErrorMessage({ Error: "<script>", Cause: "" })).toBe("The report step failed (script)");
  });
});

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("userMessage", () => {
  it("timeouts", () => {
    expect(userMessage({ Error: "States.Timeout", Cause: "" }, "run")).toBe("The run timed out");
    expect(userMessage({ Error: "States.Timeout", Cause: "" }, "plan")).toBe("Planning timed out");
  });

  it("never leaks the Cause of a task failure", () => {
    const cause = JSON.stringify({ Containers: [{ Command: ["https://bucket.s3.amazonaws.com/x?X-Amz-Signature=SECRET"] }] });
    for (const name of ["States.TaskFailed", "ECS.AmazonECSException"]) {
      const msg = userMessage({ Error: name, Cause: cause }, "run");
      expect(msg).toBe("A load generator task failed");
      expect(msg).not.toContain("SECRET");
    }
  });

  it("uses the errorMessage of Lambda JSON causes for our own errors", () => {
    const cause = JSON.stringify({ errorType: "ShardsMissing", errorMessage: "Shards 1 and 3 didn't report results", trace: ["at x"] });
    expect(userMessage({ Error: "ShardsMissing", Cause: cause }, "run")).toBe("Shards 1 and 3 didn't report results");
  });

  it("uses plain-string causes and truncates to 500", () => {
    expect(userMessage({ Error: "StartExecutionFailed", Cause: "Couldn't start the run. Try again." }, "run")).toBe("Couldn't start the run. Try again.");
    expect(userMessage({ Error: "LlmError", Cause: "x".repeat(900) }, "plan")).toHaveLength(500);
  });

  it("maps backstop statuses", () => {
    expect(userMessage({ Error: "FAILED", Cause: "" }, "run")).toBe("The run failed");
    expect(userMessage({ Error: "TIMED_OUT", Cause: "" }, "run")).toBe("The run timed out");
    expect(userMessage({ Error: "ABORTED", Cause: "" }, "run")).toBe("The run was stopped");
    expect(userMessage({ Error: "FAILED", Cause: "" }, "plan")).toBe("Planning failed");
    expect(userMessage({ Error: "TIMED_OUT", Cause: "" }, "plan")).toBe("Planning timed out");
    expect(userMessage({ Error: "ABORTED", Cause: "" }, "plan")).toBe("Planning was stopped");
  });

  it("falls back to the error name without the cause", () => {
    expect(userMessage({ Error: "TypeError", Cause: "secret stuff" }, "run")).toBe("The run failed (TypeError)");
    expect(userMessage({ Error: "TypeError", Cause: "secret stuff" }, "plan")).toBe("Planning failed (TypeError)");
  });

  it("logs the full original error", () => {
    userMessage({ Error: "States.TaskFailed", Cause: "full cause" }, "run");
    expect(vi.mocked(console.log).mock.calls.flat().join(" ")).toContain("full cause");
  });
});
