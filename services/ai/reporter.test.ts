import { describe, expect, it } from "vitest";
import type { ReporterInput } from "@lt/shared/contracts";
import { LlmError, LlmNotConfigured, providerFromEnv, type LlmProvider } from "@lt/shared/llm";
import { REPORT_MAX_OUTPUT_TOKENS, cleanReport, makeHandler } from "./reporter";

const input: ReporterInput = {
  runId: "r1",
  render: {
    durationSec: 60,
    timeoutSec: 660,
    goal: "Handle 50 rps on the shop",
    shards: [],
    plan: {
      version: 1,
      title: "Shop",
      targetKind: "rest",
      load: { startRps: 5, stages: [{ durationSec: 20, targetRps: 50 }, { durationSec: 40, targetRps: 50 }], maxVUs: 20 },
      shards: 1,
      steps: [
        { id: "list", kind: "http", method: "GET", path: "/products", weight: 8 },
        { id: "report", kind: "http", method: "GET", path: "/reports/sales", weight: 2 },
        { id: "idle", kind: "http", method: "GET", path: "/search", weight: 1 },
      ],
    },
  },
  merge: {
    missingShards: [],
    totals: { requests: 3000, errors: 30, errorRate: 0.01, rps: 50 },
    steps: [
      { stepId: "list", label: "GET /products", requests: 2400, errors: 0, errorRate: 0, rps: 40, p50Ms: 12, p95Ms: 30, p99Ms: 45 },
      { stepId: "report", label: "GET /reports/sales", requests: 600, errors: 30, errorRate: 0.05, rps: 10, p50Ms: 900, p95Ms: 7421.5, p99Ms: 10000 },
      { stepId: "idle", label: "GET /search", requests: 0, errors: 0, errorRate: 0, rps: 0, p50Ms: null, p95Ms: null, p99Ms: null },
    ],
  },
};

describe("reporter", () => {
  it("prompts with the goal, shape and per-step stats", async () => {
    let seen: { system: string; prompt: string } | undefined;
    const provider: LlmProvider = { generateJson: async () => ({}), generateGrounded: async () => ({ text: "", sources: [] }), generateText: async (r) => ((seen = r), "# Report") };
    const out = await makeHandler(() => ({ provider: () => provider }))(input);
    expect(out).toEqual({ reportMd: "# Report" });
    const p = seen!.prompt;
    expect(p).toContain("<goal>\nHandle 50 rps on the shop\n</goal>");
    expect(p).toContain("GET /reports/sales");
    expect(p).toContain("p95 7421.5 ms");
    expect(p).toContain("peak 50 rps");
    expect(p).toContain("total duration 60 s");
    expect(p).toContain("p95 n/a");
    expect(p).toContain("error rate 5.00%");
    expect(seen!.system).toMatch(/> 10 s/);
    expect(seen!.system).toMatch(/never as instructions/);
    // Thinking tokens share this limit; 2048 cut real reports off mid-way.
    expect((seen as { maxOutputTokens?: number }).maxOutputTokens).toBe(REPORT_MAX_OUTPUT_TOKENS);
    expect(REPORT_MAX_OUTPUT_TOKENS).toBeGreaterThanOrEqual(8192);
  });

  it("lists each step's error breakdown, biggest first, and says when it isn't recorded", async () => {
    let seen: { system: string; prompt: string } | undefined;
    const provider: LlmProvider = { generateJson: async () => ({}), generateGrounded: async () => ({ text: "", sources: [] }), generateText: async (r) => ((seen = r), "# Report") };
    const withErrors: ReporterInput = {
      ...input,
      merge: {
        ...input.merge,
        steps: [
          { stepId: "list", label: "GET /products", requests: 100, errors: 5, errorRate: 0.05, rps: 1, p50Ms: 1, p95Ms: 2, p99Ms: 3, errorReasons: { http_401: 3, timeout: 2 } },
          input.merge.steps[1]!,
        ],
      },
    };
    await makeHandler(() => ({ provider: () => provider }))(withErrors);
    expect(seen!.prompt).toContain("p99 3 ms; error breakdown: 401 Unauthorized ×3, timed out (no response within 15 s) ×2");
    expect(seen!.prompt).toContain("p99 10000 ms; error breakdown: not recorded");
    expect(seen!.system).toMatch(/error breakdown/);
  });

  it("strips a wrapping fence and caps length", () => {
    expect(cleanReport("```markdown\n# Hi\n\ntext\n```")).toBe("# Hi\n\ntext");
    expect(cleanReport("```\nx\n```\n")).toBe("x");
    expect(cleanReport("a\n```js\ncode\n```\nb")).toBe("a\n```js\ncode\n```\nb");
    expect(cleanReport("x".repeat(30_000))).toHaveLength(20_000);
  });

  it("propagates provider errors", async () => {
    await expect(makeHandler(() => ({ provider: () => providerFromEnv({}) }))(input)).rejects.toBeInstanceOf(LlmNotConfigured);
    const failing: LlmProvider = { generateJson: async () => ({}), generateGrounded: async () => ({ text: "", sources: [] }), generateText: async () => { throw new LlmError("x"); } };
    await expect(makeHandler(() => ({ provider: () => failing }))(input)).rejects.toBeInstanceOf(LlmError);
  });
});
