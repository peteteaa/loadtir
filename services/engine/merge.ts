/**
 * Shard summaries → merged counts and per-step stats. Pure; the merge Lambda reads the
 * summaries from S3, calls mergeRun(), then saveResults().
 */
import type { MergeResult } from "@lt/shared/contracts";
import { BUCKET_COUNT, emptyCounts, isErrorReason, mergeShards, stepStats, type ShardSummary, type StepCounts } from "@lt/shared/histogram";
import { stepLabel, totalDurationSec, type Plan } from "@lt/shared/plan";

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/**
 * Checks a summary read from S3 before trusting it. Returns null for anything malformed,
 * for the wrong shard, or for a summary that mentions steps the plan doesn't have.
 */
export function parseShardSummary(raw: unknown, shard: number, stepIds: ReadonlySet<string>): ShardSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<ShardSummary>;
  if (s.version !== 1 || s.shard !== shard || typeof s.testRunDurationMs !== "number") return null;
  if (!s.steps || typeof s.steps !== "object") return null;
  for (const [id, c] of Object.entries(s.steps)) {
    if (!stepIds.has(id)) return null;
    const counts = c as Partial<StepCounts>;
    if (!isCount(counts.errors) || !Array.isArray(counts.buckets) || counts.buckets.length !== BUCKET_COUNT) return null;
    if (!counts.buckets.every(isCount)) return null;
    if (counts.errorReasons !== undefined) {
      const er = counts.errorReasons as unknown;
      if (!er || typeof er !== "object" || Array.isArray(er)) return null;
      for (const [k, n] of Object.entries(er)) if (!isErrorReason(k) || !isCount(n)) return null;
    }
  }
  return s as ShardSummary;
}

/**
 * `summaries[i]` is shard i's parsed JSON, or null if it never arrived. Rates use the plan's
 * load duration (the time requests were being scheduled), not k6's wall clock, which also
 * includes the graceful stop.
 */
export function mergeRun(plan: Plan, summaries: unknown[]): { counts: Record<string, StepCounts>; result: MergeResult } {
  const stepIds = new Set(plan.steps.map((s) => s.id));
  const valid: ShardSummary[] = [];
  const missingShards: number[] = [];
  for (let i = 0; i < plan.shards; i++) {
    const parsed = parseShardSummary(summaries[i], i, stepIds);
    if (parsed) valid.push(parsed);
    else missingShards.push(i);
  }
  const merged = mergeShards(valid);
  const counts: Record<string, StepCounts> = {};
  for (const s of plan.steps) counts[s.id] = merged[s.id] ?? emptyCounts();

  const durationSec = totalDurationSec(plan);
  const steps = plan.steps.map((s) => ({ stepId: s.id, label: stepLabel(s), ...stepStats(counts[s.id]!, durationSec) }));
  const requests = steps.reduce((a, s) => a + s.requests, 0);
  const errors = steps.reduce((a, s) => a + s.errors, 0);
  return {
    counts,
    result: {
      steps,
      totals: {
        requests,
        errors,
        errorRate: requests ? errors / requests : 0,
        rps: Math.round((requests / durationSec) * 100) / 100,
      },
      missingShards,
    },
  };
}
