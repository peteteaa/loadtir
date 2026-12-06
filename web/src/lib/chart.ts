import type { Plan } from "@lt/shared/plan";

export interface Point {
  t: number;
  rps: number;
}

/** Corner points of the rps ramp: (0, startRps), then the end of each stage. */
export function rpsSeries(plan: Pick<Plan, "load">): Point[] {
  const pts: Point[] = [{ t: 0, rps: plan.load.startRps }];
  let t = 0;
  for (const s of plan.load.stages) {
    t += s.durationSec;
    pts.push({ t, rps: s.targetRps });
  }
  return pts;
}

/** Rounds `max` up to a "nice" axis ceiling (1, 2, 2.5, 5 x 10^n). */
export function niceMax(max: number): number {
  if (!(max > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * pow >= max) return m * pow;
  return 10 * pow;
}

export function ticks(max: number, count = 4): number[] {
  return Array.from({ length: count + 1 }, (_, i) => (max * i) / count);
}

export function scaleLinear(domain: [number, number], range: [number, number]): (v: number) => number {
  const [d0, d1] = domain;
  const [r0, r1] = range;
  if (d1 === d0) return () => r0;
  return (v) => r0 + ((v - d0) / (d1 - d0)) * (r1 - r0);
}

/** Maps latency (ms) onto 0..1 with a log scale so 5 ms and 10 s fit on one axis. */
export function logFraction(ms: number, minMs = 1, maxMs = 10000): number {
  const v = Math.min(Math.max(ms, minMs), maxMs);
  return Math.log(v / minMs) / Math.log(maxMs / minMs);
}

/** Share of traffic per step as percentages of total weight. */
export function trafficShares(weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => (total ? (w / total) * 100 : 0));
}

/**
 * Axis ceiling and ticks from 1/2/2.5/5 x 10^n steps, aiming for about `target` intervals.
 * With `integer`, the step is never below 1.
 */
export function niceTicks(maxValue: number, target = 4, integer = true): { max: number; ticks: number[] } {
  if (!(maxValue > 0)) return { max: 1, ticks: [0, 1] };
  const raw = maxValue / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  let step = 10 * pow;
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (m * pow >= raw) {
      step = m * pow;
      break;
    }
  }
  if (integer) step = Math.max(1, Math.ceil(step) === step ? step : Math.ceil(step));
  const n = Math.ceil(maxValue / step - 1e-9);
  return { max: n * step, ticks: Array.from({ length: n + 1 }, (_, i) => +(i * step).toFixed(6)) };
}

/** Which x labels to show so they don't collide: every k-th, k a divisor of 18 so the last bucket stays. */
export function labelStride(slotPx: number, labelPx: number): number {
  const need = labelPx / Math.max(slotPx, 1);
  for (const k of [1, 2, 3, 6, 9, 18]) if (k >= need) return k;
  return 18;
}
