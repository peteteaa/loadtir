import type { RunResultsDto, RunTotals, StepResultDto } from "@lt/shared/api";
import { BUCKET_BOUNDS_MS, BUCKET_COUNT } from "@lt/shared/histogram";

const DEFAULT_BOUNDS = BUCKET_BOUNDS_MS.slice(0, -1) as number[];

/** A finite number from a number or numeric string (pg can return bigint/numeric as strings), else null. */
function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}
const count = (v: unknown) => Math.max(0, num(v) ?? 0);
/** A latency can't be negative: treat one as missing. */
const latency = (v: unknown) => {
  const n = num(v);
  return n !== null && n >= 0 ? n : null;
};

function totalsOf(raw: unknown): RunTotals {
  const t = (raw ?? {}) as Record<string, unknown>;
  const requests = count(t.requests), errors = count(t.errors);
  return { requests, errors, errorRate: num(t.errorRate) ?? (requests ? errors / requests : 0), rps: num(t.rps) ?? 0 };
}

function stepOf(raw: unknown, i: number): StepResultDto {
  const s = (raw ?? {}) as Record<string, unknown>;
  const requests = count(s.requests), errors = count(s.errors);
  const buckets = Array.isArray(s.buckets) ? s.buckets.slice(0, BUCKET_COUNT).map(count) : [];
  while (buckets.length < BUCKET_COUNT) buckets.push(0);
  return {
    stepId: typeof s.stepId === "string" && s.stepId ? s.stepId : `step_${i}`,
    label: typeof s.label === "string" && s.label ? s.label : typeof s.stepId === "string" ? s.stepId : `Step ${i + 1}`,
    requests,
    errors,
    errorRate: num(s.errorRate) ?? (requests ? errors / requests : 0),
    rps: num(s.rps) ?? 0,
    p50Ms: latency(s.p50Ms),
    p95Ms: latency(s.p95Ms),
    p99Ms: latency(s.p99Ms),
    buckets,
  };
}

/**
 * Makes a results payload safe to render: numbers are finite numbers, percentiles are number or
 * null, every step has a full bucket array, and missing arrays become empty ones. The charts and
 * tables can then assume the DTO's types instead of guarding each field.
 */
export function normalizeResults(raw: unknown, fallbackTotals: RunTotals | null = null): RunResultsDto {
  const r = (raw ?? {}) as Record<string, unknown>;
  const steps = Array.isArray(r.steps) ? r.steps.map(stepOf) : [];
  // Duplicate step ids would collide as React keys and in the chart: keep them unique.
  const seen = new Set<string>();
  for (const s of steps) {
    let id = s.stepId;
    for (let k = 2; seen.has(id); k++) id = `${s.stepId}_${k}`;
    s.stepId = id;
    seen.add(id);
  }
  const bounds = Array.isArray(r.bucketBoundsMs) && r.bucketBoundsMs.length === BUCKET_COUNT - 1 && r.bucketBoundsMs.every((b) => num(b) !== null)
    ? r.bucketBoundsMs.map((b) => num(b)!)
    : DEFAULT_BOUNDS;
  return {
    runId: typeof r.runId === "string" ? r.runId : "",
    status: r.status as RunResultsDto["status"],
    durationSec: num(r.durationSec) ?? 0,
    totals: r.totals ? totalsOf(r.totals) : totalsOf(fallbackTotals),
    steps,
    bucketBoundsMs: bounds,
  };
}
