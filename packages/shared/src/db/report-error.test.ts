import { describe, expect, it } from "vitest";
import { readableReportError } from "./runs";

describe("readableReportError (rows saved before mark-complete cleaned report errors)", () => {
  it("shows only errorMessage from a stored Lambda error payload", () => {
    const stored = JSON.stringify({
      errorType: "LlmError",
      errorMessage: "The AI provider request failed",
      trace: ["LlmError: The AI provider request failed", "    at r (/Users/someone/loadtester/packages/shared/src/llm.ts:120:13)"],
    });
    expect(readableReportError(stored)).toBe("The AI provider request failed");
  });
  it("leaves plain messages and null alone, and hides JSON without a message", () => {
    expect(readableReportError("The AI took too long to write the report")).toBe("The AI took too long to write the report");
    expect(readableReportError(null)).toBeNull();
    expect(readableReportError('{"trace":["at /var/task"]}')).toBe("The report step failed");
    expect(readableReportError("{not json")).toBe("The report step failed");
  });
});
