import { describe, expect, it } from "vitest";
import { BUCKET_COUNT } from "@lt/shared/histogram";
import { normalizeResults } from "./results";
import { formatCompact, formatInt, formatMs, formatPercent } from "./format";

const step = (over: Record<string, unknown> = {}) => ({
  stepId: "a", label: "GET /a", requests: 10, errors: 1, errorRate: 0.1, rps: 2.5, p50Ms: 5, p95Ms: 9, p99Ms: 12,
  buckets: new Array(BUCKET_COUNT).fill(0), ...over,
});
const base = (over: Record<string, unknown> = {}) => ({
  runId: "r", status: "completed", durationSec: 60, totals: { requests: 10, errors: 1, errorRate: 0.1, rps: 0.17 }, steps: [step()],
  bucketBoundsMs: [5, 10, 25, 50, 75, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000], ...over,
});

describe("normalizeResults", () => {
  it("passes a well-formed payload through unchanged", () => {
    expect(normalizeResults(base())).toEqual(base());
  });

  it("turns numeric strings (bigint/numeric from pg) into numbers", () => {
    const r = normalizeResults(base({ steps: [step({ requests: "5129", errors: "3", rps: "42.74", p95Ms: "83.1", buckets: ["1", "2"] })], totals: { requests: "5129", errors: "3", errorRate: "0.0006", rps: "42.7" } }));
    expect(r.steps[0]).toMatchObject({ requests: 5129, errors: 3, rps: 42.74, p95Ms: 83.1 });
    expect(r.steps[0]!.buckets.slice(0, 3)).toEqual([1, 2, 0]);
    expect(r.totals).toEqual({ requests: 5129, errors: 3, errorRate: 0.0006, rps: 42.7 });
  });

  it("keeps null percentiles null and drops non-numbers to null", () => {
    const r = normalizeResults(base({ steps: [step({ p50Ms: null, p95Ms: "abc", p99Ms: Number.NaN }), step({ stepId: "b", p50Ms: -5, p95Ms: 0, p99Ms: 1e309 })] }));
    expect(r.steps[0]).toMatchObject({ p50Ms: null, p95Ms: null, p99Ms: null });
    expect(r.steps[1]).toMatchObject({ p50Ms: null, p95Ms: 0, p99Ms: null });
  });

  it("gives every step a full, non-negative bucket array", () => {
    const r = normalizeResults(base({ steps: [step({ buckets: undefined }), step({ stepId: "b", buckets: [3, -1, null, "x", 2, ...new Array(30).fill(1)] })] }));
    expect(r.steps[0]!.buckets).toEqual(new Array(BUCKET_COUNT).fill(0));
    expect(r.steps[1]!.buckets).toHaveLength(BUCKET_COUNT);
    expect(r.steps[1]!.buckets.slice(0, 5)).toEqual([3, 0, 0, 0, 2]);
  });

  it("derives the error rate when it's missing", () => {
    expect(normalizeResults(base({ steps: [step({ errorRate: undefined, requests: 4, errors: 1 })] })).steps[0]!.errorRate).toBe(0.25);
    expect(normalizeResults(base({ steps: [step({ errorRate: undefined, requests: 0, errors: 0 })] })).steps[0]!.errorRate).toBe(0);
  });

  it("makes duplicate or missing step ids unique and labels missing labels", () => {
    const r = normalizeResults(base({ steps: [step(), step(), step({ stepId: undefined, label: "" })] }));
    expect(r.steps.map((s) => s.stepId)).toEqual(["a", "a_2", "step_2"]);
    expect(r.steps[2]!.label).toBe("Step 3");
  });

  it("survives a missing or empty payload", () => {
    for (const raw of [null, undefined, {}, { steps: "nope", totals: null }]) {
      const r = normalizeResults(raw);
      expect(r.steps).toEqual([]);
      expect(r.totals).toEqual({ requests: 0, errors: 0, errorRate: 0, rps: 0 });
      expect(r.bucketBoundsMs).toHaveLength(BUCKET_COUNT - 1);
    }
  });

  it("falls back to the run's totals and the default bucket bounds", () => {
    const r = normalizeResults(base({ totals: undefined, bucketBoundsMs: [1, 2] }), { requests: 7, errors: 0, errorRate: 0, rps: 1 });
    expect(r.totals).toEqual({ requests: 7, errors: 0, errorRate: 0, rps: 1 });
    expect(r.bucketBoundsMs[r.bucketBoundsMs.length - 1]).toBe(10000);
  });
});

describe("format helpers with bad input", () => {
  it("render n/a instead of NaN", () => {
    expect(formatMs(Number.NaN)).toBe("n/a");
    expect(formatMs(undefined as unknown as null)).toBe("n/a");
    expect(formatPercent(Number.NaN)).toBe("n/a");
    expect(formatInt(Number.POSITIVE_INFINITY)).toBe("n/a");
    expect(formatCompact(Number.NaN)).toBe("0");
  });
});
