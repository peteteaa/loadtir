/**
 * Latency histograms with fixed bucket bounds, so shards merge by plain addition and the
 * merged percentiles are exactly what one big run would have produced (to bucket precision).
 *
 * Bucket i counts samples with BOUNDS[i-1] < ms <= BOUNDS[i] (BOUNDS[-1] = 0). The last
 * bucket is +Inf. The k6 script uses the same rule; see bucketIndexSource().
 */
export const BUCKET_BOUNDS_MS = [
  5, 10, 25, 50, 75, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000, Infinity,
] as const;

export const BUCKET_COUNT = BUCKET_BOUNDS_MS.length;
const FINITE_BOUNDS = BUCKET_BOUNDS_MS.slice(0, -1) as number[];

export function bucketIndex(ms: number): number {
  for (let i = 0; i < FINITE_BOUNDS.length; i++) if (ms <= FINITE_BOUNDS[i]!) return i;
  return FINITE_BOUNDS.length;
}

/** The same function as JS source, for the rendered k6 script. */
export function bucketIndexSource(name = "bucketIndex"): string {
  return (
    `const BOUNDS = ${JSON.stringify(FINITE_BOUNDS)};\n` +
    `function ${name}(ms) { for (let i = 0; i < BOUNDS.length; i++) if (ms <= BOUNDS[i]) return i; return BOUNDS.length; }`
  );
}

/** k6 metric names. k6 allows [A-Za-z0-9_]; step ids are already [a-z0-9_]. */
export const metricNames = {
  bucket: (stepId: string, i: number) => `lt_b_${stepId}_${i}`,
  errors: (stepId: string) => `lt_err_${stepId}`,
};

/** One step's counts from one shard, or merged across shards. */
export interface StepCounts {
  errors: number;
  /** Length BUCKET_COUNT. Total requests = sum. */
  buckets: number[];
}

/** What each shard's handleSummary writes to S3. */
export interface ShardSummary {
  version: 1;
  shard: number;
  /** Wall-clock length of the shard's test, from k6's state.testRunDurationMs. */
  testRunDurationMs: number;
  steps: Record<string, StepCounts>;
  /** k6's own top-level numbers, kept for debugging; not used in the math. */
  k6: { iterations: number; droppedIterations: number; vusMax: number };
}

export function emptyCounts(): StepCounts {
  return { errors: 0, buckets: new Array<number>(BUCKET_COUNT).fill(0) };
}

export function totalRequests(c: StepCounts): number {
  return c.buckets.reduce((a, b) => a + b, 0);
}

/** Sums shards per step. Throws on malformed input instead of silently producing bad stats. */
export function mergeShards(shards: ShardSummary[]): Record<string, StepCounts> {
  const out: Record<string, StepCounts> = {};
  for (const s of shards) {
    if (s.version !== 1) throw new Error(`shard ${s.shard}: unknown summary version ${String(s.version)}`);
    for (const [stepId, c] of Object.entries(s.steps)) {
      if (c.buckets.length !== BUCKET_COUNT) {
        throw new Error(`shard ${s.shard} step ${stepId}: expected ${BUCKET_COUNT} buckets, got ${c.buckets.length}`);
      }
      const acc = (out[stepId] ??= emptyCounts());
      acc.errors += c.errors;
      c.buckets.forEach((n, i) => {
        if (!Number.isFinite(n) || n < 0) throw new Error(`shard ${s.shard} step ${stepId}: bad count ${n}`);
        acc.buckets[i]! += n;
      });
    }
  }
  return out;
}

/**
 * Quantile q in (0, 1], linearly interpolated inside the bucket that holds the q-th sample
 * (the Prometheus histogram_quantile rule). Returns null with no samples. A quantile that
 * lands in the +Inf bucket returns 10000, meaning "at least 10 s"; see isOverflow().
 */
export function percentile(buckets: readonly number[], q: number): number | null {
  if (!(q > 0 && q <= 1)) throw new RangeError(`quantile must be in (0, 1], got ${q}`);
  const total = buckets.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const rank = q * total;
  let cum = 0;
  for (let i = 0; i < BUCKET_COUNT; i++) {
    const n = buckets[i] ?? 0;
    if (n > 0 && cum + n >= rank) {
      const lo = i === 0 ? 0 : BUCKET_BOUNDS_MS[i - 1]!;
      const hi = BUCKET_BOUNDS_MS[i]!;
      if (hi === Infinity) return lo;
      return lo + ((rank - cum) / n) * (hi - lo);
    }
    cum += n;
  }
  return FINITE_BOUNDS[FINITE_BOUNDS.length - 1]!;
}

export function isOverflow(ms: number | null): boolean {
  return ms !== null && ms >= FINITE_BOUNDS[FINITE_BOUNDS.length - 1]!;
}

export interface StepStats {
  requests: number;
  errors: number;
  errorRate: number;
  rps: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

const round1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);

export function stepStats(c: StepCounts, durationSec: number): StepStats {
  const requests = totalRequests(c);
  return {
    requests,
    errors: c.errors,
    errorRate: requests ? c.errors / requests : 0,
    rps: durationSec > 0 ? Math.round((requests / durationSec) * 100) / 100 : 0,
    p50Ms: round1(percentile(c.buckets, 0.5)),
    p95Ms: round1(percentile(c.buckets, 0.95)),
    p99Ms: round1(percentile(c.buckets, 0.99)),
  };
}
