/**
 * Payloads that cross a process boundary: Step Functions state input/output, direct
 * Lambda-to-Lambda invokes (out-of-VPC → in-VPC), and the S3 key layout. Both sides
 * import these types, so a change here shows up as a type error on both.
 */
import type { Plan, TargetKind } from "./plan";
import type { StepStats } from "./histogram";
import type { RunSummaryDto, TestSummaryDto } from "./api";

export type TestStatus = "planning" | "plan_ready" | "plan_failed";
export type RunStatus = "queued" | "running" | "merging" | "reporting" | "completed" | "failed";
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["queued", "running", "merging", "reporting"];

/**
 * The signed-in user, from the Cognito authorizer claims. There are no roles (testing phase,
 * PLAN.md change 6). Users only ever see their own rows.
 */
export interface Caller {
  sub: string;
  email: string | null;
}

/** Error shape a Step Functions Catch puts at its ResultPath. */
export interface SfnError {
  Error: string;
  Cause: string;
}

/** Result of an in-VPC data Lambda invoked directly by an out-of-VPC one. */
export type DataResult<T> = ({ ok: true } & T) | { ok: false; status: 400 | 403 | 404 | 409 | 429; error: string };

// ---- Create test: create-test (no VPC) → tests-insert (VPC) → StartExecution(planning) ----

export interface TestsInsertRequest {
  caller: Caller;
  targetId: string;
  goal: string;
}
/** `test` is what create-test returns to the SPA (202); `planning` is the state machine input. */
export type TestsInsertResponse = DataResult<{ test: TestSummaryDto; planning: PlanningInput }>;

// ---- Planning state machine. Execution name = testId. ----

export interface PlanningInput {
  testId: string;
  goal: string;
  target: {
    id: string;
    kind: TargetKind;
    baseUrl: string;
    specUrl: string | null;
  };
}

/** discovery → ResultPath $.discovery */
export interface DiscoveryResult {
  discoveryKey: string;
  endpointCount: number;
}

/** planner → ResultPath $.planner */
export interface PlannerResult {
  plan: Plan;
  attempts: number;
}

/** planner input is the whole state after discovery. */
export type PlannerInput = PlanningInput & { discovery: DiscoveryResult };

/** save-plan input is the whole state. */
export type SavePlanInput = PlanningInput & { discovery: DiscoveryResult; planner: PlannerResult };

/** mark-plan-failed: Catch with ResultPath $.error. Also invoked by create-test if StartExecution fails. */
export interface MarkPlanFailedInput {
  testId: string;
  error: SfnError;
}

// ---- Approve and run: approve-run (no VPC) → runs-create (VPC) → StartExecution(run) ----

export interface RunsCreateRequest {
  caller: Caller;
  testId: string;
  /** Whether the user typed in a token. The token itself never reaches lt-api; approve-run writes it to S3. */
  hasAuthToken?: boolean;
}
/** `run` is what approve-run returns to the SPA (202); `input` is the run state machine input. */
export type RunsCreateResponse = DataResult<{ run: RunSummaryDto; input: RunInput }>;

// ---- Run state machine. Execution name = runId. ----

export interface RunInput {
  runId: string;
}

export interface ShardTask {
  index: number;
  /** Presigned GET for the rendered script. */
  scriptUrl: string;
  /** Presigned PUT for the shard's ShardSummary. */
  summaryUrl: string;
}

/** render-script → ResultPath $.render. The Map state iterates over `shards`. */
export interface RenderResult {
  durationSec: number;
  /** runTimeoutSec(durationSec): each k6 task's timeout, and the presigned URLs' lifetime. */
  timeoutSec: number;
  /** The run's plan snapshot and the test's goal, carried for the reporter (which has no DB access). */
  plan: Plan;
  goal: string;
  shards: ShardTask[];
}

/** merge input is the whole state after the Map (whose own result is discarded). */
export type MergeInput = RunInput & { render: RenderResult };

/** merge → ResultPath $.merge */
export interface MergeResult {
  steps: Array<StepStats & { stepId: string; label: string }>;
  totals: { requests: number; errors: number; errorRate: number; rps: number };
  /** Shards whose summary was missing or invalid. A run with any is marked failed. */
  missingShards: number[];
}

/** reporter input is the whole state after merge. */
export type ReporterInput = MergeInput & { merge: MergeResult };

/**
 * reporter → ResultPath $.report. Its Catch puts the error at $.reportError and a Pass state
 * reshapes it to $.report = { error }, so mark-complete always sees this union (or nothing).
 */
export type ReportResult = { reportMd: string } | { error: SfnError };

/** mark-complete input is the whole state. */
export type MarkCompleteInput = RunInput & { render: RenderResult; merge: MergeResult; report?: ReportResult };

/** cleanup: Catch with ResultPath $.error. Also invoked by approve-run if StartExecution fails. */
export interface CleanupInput {
  runId: string;
  error: SfnError;
}

// ---- S3 layout (data bucket). runs/ has a 30-day lifecycle rule. ----

export const s3Keys = {
  discovery: (testId: string) => `discovery/${testId}.json`,
  script: (runId: string) => `runs/${runId}/script.js`,
  shardSummary: (runId: string, index: number) => `runs/${runId}/shard-${index}.json`,
  /** { "token": string }, written by approve-run, read and deleted by render-script. */
  authToken: (runId: string) => `runs/${runId}/auth-token.json`,
};

/** Step Functions timeout for a run, and the presigned URL lifetime that must outlast it. */
export function runTimeoutSec(planDurationSec: number): number {
  return planDurationSec + 600;
}

// ---- Dispatcher envelopes (lt-api, lt-engine, lt-ai) ----

/** Direct invoke of lt-api by create-test / approve-run. */
export type ApiDataInvoke =
  | { action: "tests-insert"; request: TestsInsertRequest }
  | { action: "runs-create"; request: RunsCreateRequest };
/** lt-engine payload: from Step Functions, from the EventBridge backstops, and from create-test / approve-run. */
export type EngineStep =
  | { step: "render-script"; input: RunInput }
  | { step: "merge-run"; input: MergeInput }
  | { step: "mark-complete"; input: MarkCompleteInput }
  | { step: "cleanup"; input: CleanupInput }
  | { step: "save-plan"; input: SavePlanInput }
  | { step: "mark-plan-failed"; input: MarkPlanFailedInput };
/** lt-ai payload from Step Functions. */
export type AiStep =
  | { step: "discovery"; input: PlanningInput }
  | { step: "planner"; input: PlannerInput }
  | { step: "reporter"; input: ReporterInput };
