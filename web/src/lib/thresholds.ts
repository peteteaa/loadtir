import type { StepStats } from "@lt/shared/histogram";
import type { Plan } from "@lt/shared/plan";

export interface ThresholdResult {
  /** null when the plan sets no threshold. */
  pass: boolean | null;
  failures: string[];
}

export function checkThresholds(step: Pick<StepStats, "p95Ms" | "errorRate">, thresholds: Plan["thresholds"]): ThresholdResult {
  const t = thresholds ?? {};
  if (t.p95Ms === undefined && t.maxErrorRate === undefined) return { pass: null, failures: [] };
  const failures: string[] = [];
  if (t.p95Ms !== undefined && (step.p95Ms === null || step.p95Ms > t.p95Ms)) failures.push(`p95 above ${t.p95Ms} ms`);
  if (t.maxErrorRate !== undefined && step.errorRate > t.maxErrorRate) failures.push(`error rate above ${t.maxErrorRate * 100}%`);
  return { pass: failures.length === 0, failures };
}
