import { describe, expect, it } from "vitest";
import { bucketLabel, formatDuration, formatMs, formatPercent, truncate } from "./format";
import { labelStride, logFraction, niceMax, niceTicks, rpsSeries, scaleLinear, ticks, trafficShares } from "./chart";
import { nextPollDelay } from "./poll";

describe("format", () => {
  it("formats latency, with overflow", () => {
    expect(formatMs(null)).toBe("n/a");
    expect(formatMs(10000)).toBe("> 10 s");
    expect(formatMs(2223.4)).toBe("2.22 s");
    expect(formatMs(79.6)).toBe("80 ms");
    expect(formatMs(4.25)).toBe("4.3 ms");
  });
  it("formats percent, duration, truncation", () => {
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(0.0123)).toBe("1.2%");
    expect(formatPercent(0.001)).toBe("0.1%");
    expect(formatPercent(0.0037)).toBe("0.37%");
    expect(formatPercent(0.00012)).toBe("0.012%");
    expect(formatPercent(0.029)).toBe("2.9%");
    expect(formatPercent(0.01)).toBe("1.0%");
    expect(formatPercent(1)).toBe("100%");
    expect(formatDuration(150)).toBe("2m 30s");
    expect(formatDuration(45)).toBe("45s");
    expect(truncate("abcdef", 4)).toBe("abc…");
  });
  it("labels buckets", () => {
    const b = [5, 1000, 10000];
    expect(bucketLabel(b, 0)).toBe("5");
    expect(bucketLabel(b, 1)).toBe("1s");
    expect(bucketLabel(b, 3)).toBe("> 10 s");
  });
});

describe("chart", () => {
  it("builds the rps series", () => {
    const pts = rpsSeries({ load: { startRps: 5, maxVUs: 1, stages: [{ durationSec: 10, targetRps: 50 }, { durationSec: 20, targetRps: 50 }] } });
    expect(pts).toEqual([{ t: 0, rps: 5 }, { t: 10, rps: 50 }, { t: 30, rps: 50 }]);
  });
  it("scales", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(43)).toBe(50);
    expect(niceMax(500)).toBe(500);
    expect(niceMax(501)).toBe(1000);
    expect(ticks(100, 4)).toEqual([0, 25, 50, 75, 100]);
    const s = scaleLinear([0, 10], [0, 100]);
    expect(s(5)).toBe(50);
    expect(scaleLinear([3, 3], [7, 9])(3)).toBe(7);
    expect(logFraction(1)).toBe(0);
    expect(logFraction(10000)).toBe(1);
    expect(logFraction(0.1)).toBe(0);
  });
  it("computes traffic shares", () => {
    expect(trafficShares([1, 1, 2])).toEqual([25, 25, 50]);
    expect(trafficShares([])).toEqual([]);
  });
});

describe("poll backoff", () => {
  it("starts at 2s, x1.5, caps at 15s", () => {
    const seq = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => nextPollDelay(i));
    expect(seq.slice(0, 3)).toEqual([2000, 3000, 4500]);
    expect(seq[seq.length - 1]).toBe(15000);
    expect(Math.max(...seq)).toBe(15000);
  });
});

import { checkThresholds } from "./thresholds";
describe("thresholds", () => {
  it("passes, fails and skips", () => {
    expect(checkThresholds({ p95Ms: 80, errorRate: 0 }, undefined).pass).toBeNull();
    expect(checkThresholds({ p95Ms: 80, errorRate: 0.001 }, { p95Ms: 500, maxErrorRate: 0.01 }).pass).toBe(true);
    const r = checkThresholds({ p95Ms: 2000, errorRate: 0.05 }, { p95Ms: 500, maxErrorRate: 0.01 });
    expect(r.pass).toBe(false);
    expect(r.failures).toHaveLength(2);
    expect(checkThresholds({ p95Ms: null, errorRate: 0 }, { p95Ms: 500 }).pass).toBe(false);
  });
});

describe("niceTicks", () => {
  it("uses 1/2/2.5/5 x 10^n steps", () => {
    expect(niceTicks(2900)).toEqual({ max: 3000, ticks: [0, 1000, 2000, 3000] });
    expect(niceTicks(5000)).toEqual({ max: 6000, ticks: [0, 2000, 4000, 6000] });
    expect(niceTicks(500).ticks).toEqual([0, 200, 400, 600]);
    expect(niceTicks(43).ticks).toEqual([0, 20, 40, 60]);
    expect(niceTicks(0)).toEqual({ max: 1, ticks: [0, 1] });
  });
  it("keeps integer steps for small counts and 4-6 ticks", () => {
    expect(niceTicks(3).ticks).toEqual([0, 1, 2, 3]);
    for (const m of [7, 130, 999, 12345, 480000]) {
      const t = niceTicks(m);
      expect(t.max).toBeGreaterThanOrEqual(m);
      expect(t.ticks.length).toBeGreaterThanOrEqual(3);
      expect(t.ticks.length).toBeLessThanOrEqual(7);
    }
  });
  it("picks a label stride that divides 18", () => {
    expect(labelStride(40, 30)).toBe(1);
    expect(labelStride(16, 36)).toBe(3);
    expect(labelStride(5, 40)).toBe(9);
  });
});
