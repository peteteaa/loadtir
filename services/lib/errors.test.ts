import { beforeEach, describe, expect, it, vi } from "vitest";
import { userMessage } from "./errors";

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
