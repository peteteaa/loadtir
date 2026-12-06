import { describe, it, expect } from "vitest";
import {
  BUCKET_BOUNDS_MS,
  bucketIndex,
  bucketIndexSource,
  percentile,
  isOverflow,
  mergeShards,
  stepStats,
  emptyCounts,
  totalRequests,
  type ShardSummary,
  type StepCounts,
} from "./histogram";

const counts = (entries: Record<number, number>, errors = 0): StepCounts => {
  const c = emptyCounts();
  for (const [i, n] of Object.entries(entries)) c.buckets[Number(i)] = n;
  c.errors = errors;
  return c;
};
const shard = (n: number, steps: Record<string, StepCounts>, over: Partial<ShardSummary> = {}): ShardSummary => ({
  version: 1,
  shard: n,
  testRunDurationMs: 1000,
  steps,
  k6: { iterations: 0, droppedIterations: 0, vusMax: 0 },
  ...over,
});

describe("bucketIndex", () => {
  it("has 19 bounds ending in Infinity", () => {
    expect(BUCKET_BOUNDS_MS).toHaveLength(19);
    expect(BUCKET_BOUNDS_MS[18]).toBe(Infinity);
  });
  it.each([
    [0, 0],
    [5, 0],
    [5.0001, 1],
    [10, 1],
    [10000, 17],
    [10000.1, 18],
    [1e9, 18],
  ])("bucketIndex(%d) = %d", (ms, idx) => expect(bucketIndex(ms)).toBe(idx));
});

describe("bucketIndexSource", () => {
  it("agrees with bucketIndex", () => {
    const fn = new Function(bucketIndexSource() + "; return bucketIndex;")() as (ms: number) => number;
    const finite = BUCKET_BOUNDS_MS.filter((b) => Number.isFinite(b));
    const inputs = [0, 20000, ...finite, ...finite.map((b) => b + 0.001), ...finite.map((b) => b - 0.001)];
    for (const ms of inputs) expect(fn(ms), `ms=${ms}`).toBe(bucketIndex(ms));
  });
});

describe("percentile", () => {
  it("returns null with no samples", () => expect(percentile(emptyCounts().buckets, 0.5)).toBeNull());
  it.each([0, 1.1, NaN])("throws RangeError for q=%s", (q) => {
    expect(() => percentile(counts({ 0: 1 }).buckets, q)).toThrow(RangeError);
  });
  it("interpolates inside bucket 0", () => expect(percentile(counts({ 0: 10 }).buckets, 0.5)).toBe(2.5));
  it("interpolates inside bucket 5 (75..100]", () => {
    expect(percentile(counts({ 5: 10 }).buckets, 0.5)).toBe(87.5);
  });
  it("handles a mixed example", () => {
    // buckets: idx0 (0,5] = 4, idx1 (5,10] = 4, idx2 (10,25] = 2; total 10
    // p50: rank 5. idx0 cum 4 < 5. idx1 cum 8 >= 5 -> 5 + ((5-4)/4)*(10-5) = 6.25
    // p95: rank 9.5. idx2 cum 10 >= 9.5 -> 10 + ((9.5-8)/2)*(25-10) = 21.25
    const b = counts({ 0: 4, 1: 4, 2: 2 }).buckets;
    expect(percentile(b, 0.5)).toBeCloseTo(6.25, 10);
    expect(percentile(b, 0.95)).toBeCloseTo(21.25, 10);
  });
  it("returns 10000 when the quantile lands in the +Inf bucket", () => {
    const p = percentile(counts({ 18: 5 }).buckets, 0.5);
    expect(p).toBe(10000);
    expect(isOverflow(p)).toBe(true);
  });
  it("isOverflow boundaries", () => {
    expect(isOverflow(10000)).toBe(true);
    expect(isOverflow(9999)).toBe(false);
    expect(isOverflow(null)).toBe(false);
  });
});

describe("mergeShards", () => {
  const a = shard(0, { x: counts({ 0: 3, 5: 2 }, 1), y: counts({ 1: 4 }, 0) });
  const b = shard(1, { x: counts({ 0: 1, 18: 1 }, 2) });
  const c = shard(2, { x: counts({ 5: 5 }, 0), z: counts({ 2: 7 }, 3) });

  it("sums buckets and errors, including steps in only one shard", () => {
    const m = mergeShards([a, b, c]);
    expect(Object.keys(m).sort()).toEqual(["x", "y", "z"]);
    expect(m.x!.errors).toBe(3);
    expect(m.x!.buckets[0]).toBe(4);
    expect(m.x!.buckets[5]).toBe(7);
    expect(m.x!.buckets[18]).toBe(1);
    expect(totalRequests(m.x!)).toBe(12);
    expect(m.y).toEqual(a.steps.y);
    expect(m.z).toEqual(c.steps.z);
  });

  it("percentile of merged equals percentile of an independent element-wise sum", () => {
    const sum = new Array<number>(19).fill(0);
    for (const s of [a, b, c]) s.steps.x!.buckets.forEach((n, i) => (sum[i]! += n));
    const m = mergeShards([a, b, c]);
    for (const q of [0.5, 0.95, 0.99]) expect(percentile(m.x!.buckets, q)).toBe(percentile(sum, q));
  });

  it("does not mutate inputs", () => {
    const before = JSON.stringify([a, b, c]);
    mergeShards([a, b, c]);
    expect(JSON.stringify([a, b, c])).toBe(before);
  });

  it("throws on wrong bucket length", () => {
    expect(() => mergeShards([shard(0, { x: { errors: 0, buckets: [1, 2, 3] } })])).toThrow();
  });
  it("throws on unknown version", () => {
    expect(() => mergeShards([shard(0, {}, { version: 2 as unknown as 1 })])).toThrow();
  });
  it("throws on a negative count", () => {
    expect(() => mergeShards([shard(0, { x: counts({ 3: -1 }) })])).toThrow();
  });
});

describe("stepStats", () => {
  it("computes requests, errorRate, rps and rounded percentiles", () => {
    // 50 in (0,5], 50 in (5,10]; 5 errors; 30s
    // p50: rank 50 -> idx0 cum 50>=50 -> 0 + (50/50)*5 = 5
    // p95: rank 95 -> idx1: 5 + (45/50)*5 = 9.5
    // p99: rank 99 -> idx1: 5 + (49/50)*5 = 9.9
    const s = stepStats(counts({ 0: 50, 1: 50 }, 5), 30);
    expect(s.requests).toBe(100);
    expect(s.errors).toBe(5);
    expect(s.errorRate).toBe(0.05);
    expect(s.rps).toBe(3.33);
    expect(s.p50Ms).toBe(5);
    expect(s.p95Ms).toBe(9.5);
    expect(s.p99Ms).toBe(9.9);
  });
  it("rounds percentiles to 1 decimal", () => {
    const b = counts({ 3: 7 }); // (25,50]
    const raw = percentile(b.buckets, 0.99)!;
    expect(Number.isInteger(raw * 10)).toBe(false); // genuinely needs rounding
    const s = stepStats(b, 1);
    expect(Math.abs(s.p99Ms! - raw)).toBeLessThanOrEqual(0.05 + 1e-9);
    expect(Number.isInteger(Math.round(s.p99Ms! * 10))).toBe(true);
    expect(s.p99Ms).toBe(Math.round(raw * 10) / 10);
  });
  it("durationSec 0 gives rps 0", () => expect(stepStats(counts({ 0: 10 }), 0).rps).toBe(0));
  it("empty counts give nulls and errorRate 0", () => {
    expect(stepStats(emptyCounts(), 10)).toEqual({
      requests: 0,
      errors: 0,
      errorRate: 0,
      rps: 0,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
    });
  });
});
