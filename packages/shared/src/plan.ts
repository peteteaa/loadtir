import { Ajv, type ErrorObject } from "ajv";

/**
 * Hard limits. The JSON schema enforces the per-field ones; validatePlan() enforces the
 * cross-field ones (total duration, VUs vs shards, step kind vs target kind). render-script
 * calls validatePlan() again before rendering, so a plan edited straight in the database
 * still can't exceed them.
 */
export const CAPS = {
  maxVUs: 200,
  maxRps: 500,
  maxDurationSec: 600,
  maxShards: 4,
  maxSteps: 20,
  maxStages: 10,
  maxActiveRunsPerUser: 1,
  maxRunsPerUserPerDay: 20,
  // Sign-up is open (PLAN.md change 6): bound what one account can store and spend on the LLM.
  maxTargetsPerUser: 25,
  maxTestsPerUserPerDay: 30,
} as const;

export type TargetKind = "rest" | "mcp";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A REST request. `path` is appended to the target's base URL; it can never name another host. */
export interface HttpStep {
  id: string;
  kind: "http";
  method: HttpMethod;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  /** Any JSON value; sent as application/json. */
  body?: unknown;
  /** Relative share of traffic, 1..100. */
  weight: number;
  /** Statuses that count as success. Default: 200-399. */
  expectStatus?: number[];
}

/** An MCP `tools/call` against the target's MCP endpoint. */
export interface McpStep {
  id: string;
  kind: "mcp";
  tool: string;
  arguments: Record<string, unknown>;
  weight: number;
}

export type PlanStep = HttpStep | McpStep;

/** Ramp linearly to `targetRps` over `durationSec` (k6 ramping-arrival-rate stage). */
export interface Stage {
  durationSec: number;
  targetRps: number;
}

export interface Plan {
  version: 1;
  title: string;
  targetKind: TargetKind;
  load: {
    startRps: number;
    stages: Stage[];
    /** Upper bound on concurrent VUs across all shards. */
    maxVUs: number;
  };
  shards: number;
  steps: PlanStep[];
  thresholds?: {
    p95Ms?: number;
    maxErrorRate?: number;
  };
  /** Free text from the planner or the user: assumptions, what to watch. */
  notes?: string;
}

const STEP_ID = "^[a-z][a-z0-9_]{0,31}$";
// One leading slash (a second would make it protocol-relative), no whitespace,
// backslashes, query or fragment. The query goes in `query`.
const PATH = "^/(?!/)[^\\s\\\\?#]*$";
const HEADER_NAME = "^[A-Za-z0-9-]{1,64}$";
const NO_NEWLINES = "^[^\\r\\n]*$";

/** Headers a plan may not set: hop-by-hop, framing, or routing. */
export const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "te",
  "upgrade",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "mcp-session-id",
]);

const stepWeight = { type: "integer", minimum: 1, maximum: 100 } as const;

export const PLAN_SCHEMA = {
  $id: "https://loadtester.local/plan.json",
  type: "object",
  additionalProperties: false,
  required: ["version", "title", "targetKind", "load", "shards", "steps"],
  properties: {
    version: { const: 1 },
    title: { type: "string", minLength: 1, maxLength: 120 },
    targetKind: { enum: ["rest", "mcp"] },
    load: {
      type: "object",
      additionalProperties: false,
      required: ["startRps", "stages", "maxVUs"],
      properties: {
        startRps: { type: "integer", minimum: 0, maximum: CAPS.maxRps },
        stages: {
          type: "array",
          minItems: 1,
          maxItems: CAPS.maxStages,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["durationSec", "targetRps"],
            properties: {
              durationSec: { type: "integer", minimum: 1, maximum: CAPS.maxDurationSec },
              targetRps: { type: "integer", minimum: 0, maximum: CAPS.maxRps },
            },
          },
        },
        maxVUs: { type: "integer", minimum: 1, maximum: CAPS.maxVUs },
      },
    },
    shards: { type: "integer", minimum: 1, maximum: CAPS.maxShards },
    steps: {
      type: "array",
      minItems: 1,
      maxItems: CAPS.maxSteps,
      items: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["id", "kind", "method", "path", "weight"],
            properties: {
              id: { type: "string", pattern: STEP_ID },
              kind: { const: "http" },
              method: { enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
              path: { type: "string", minLength: 1, maxLength: 512, pattern: PATH },
              query: {
                type: "object",
                maxProperties: 20,
                additionalProperties: { type: "string", maxLength: 512, pattern: NO_NEWLINES },
              },
              headers: {
                type: "object",
                maxProperties: 20,
                propertyNames: { pattern: HEADER_NAME },
                additionalProperties: { type: "string", maxLength: 1024, pattern: NO_NEWLINES },
              },
              body: {},
              weight: stepWeight,
              expectStatus: {
                type: "array",
                minItems: 1,
                maxItems: 10,
                items: { type: "integer", minimum: 100, maximum: 599 },
              },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["id", "kind", "tool", "arguments", "weight"],
            properties: {
              id: { type: "string", pattern: STEP_ID },
              kind: { const: "mcp" },
              tool: { type: "string", minLength: 1, maxLength: 128 },
              arguments: { type: "object" },
              weight: stepWeight,
            },
          },
        ],
      },
    },
    thresholds: {
      type: "object",
      additionalProperties: false,
      properties: {
        p95Ms: { type: "integer", minimum: 1, maximum: 60000 },
        maxErrorRate: { type: "number", minimum: 0, maximum: 1 },
      },
    },
    notes: { type: "string", maxLength: 4000 },
  },
} as const;

const ajv = new Ajv({ allErrors: true, strict: true });
const validateSchema = ajv.compile<Plan>(PLAN_SCHEMA);

export type PlanValidation = { ok: true; plan: Plan } | { ok: false; errors: string[] };

function formatAjvError(e: ErrorObject): string {
  const where = e.instancePath || "(root)";
  if (e.keyword === "additionalProperties") {
    return `${where}: unknown property "${(e.params as { additionalProperty: string }).additionalProperty}"`;
  }
  return `${where}: ${e.message ?? e.keyword}`;
}

export function totalDurationSec(plan: Pick<Plan, "load">): number {
  return plan.load.stages.reduce((s, st) => s + st.durationSec, 0);
}

export function peakRps(plan: Pick<Plan, "load">): number {
  return Math.max(plan.load.startRps, ...plan.load.stages.map((s) => s.targetRps));
}

/**
 * Schema plus cross-field rules. `targetKind` is the kind of the target the plan will run
 * against; pass it whenever it's known so a REST plan can't be pointed at an MCP target.
 * Error strings are written to be fed back to the planner LLM as-is.
 */
export function validatePlan(input: unknown, opts: { targetKind?: TargetKind } = {}): PlanValidation {
  if (!validateSchema(input)) {
    // anyOf failures report every branch; keep the list short and deduplicated.
    const errors = [...new Set((validateSchema.errors ?? []).map(formatAjvError))].slice(0, 20);
    return { ok: false, errors };
  }
  const plan = input;
  const errors: string[] = [];

  const duration = totalDurationSec(plan);
  if (duration > CAPS.maxDurationSec) {
    errors.push(`/load/stages: total duration ${duration}s exceeds the ${CAPS.maxDurationSec}s cap`);
  }
  if (peakRps(plan) === 0) {
    errors.push("/load: every stage targets 0 rps, so the test would send nothing");
  }
  if (plan.load.maxVUs < plan.shards) {
    errors.push(`/load/maxVUs: ${plan.load.maxVUs} VUs can't be split across ${plan.shards} shards`);
  }
  if (opts.targetKind && plan.targetKind !== opts.targetKind) {
    errors.push(`/targetKind: plan is "${plan.targetKind}" but the target is "${opts.targetKind}"`);
  }

  const wantKind = plan.targetKind === "rest" ? "http" : "mcp";
  const seen = new Set<string>();
  plan.steps.forEach((step, i) => {
    if (step.kind !== wantKind) {
      errors.push(`/steps/${i}: a ${plan.targetKind} plan can only contain "${wantKind}" steps`);
    }
    if (seen.has(step.id)) errors.push(`/steps/${i}/id: duplicate id "${step.id}"`);
    seen.add(step.id);
    if (step.kind === "http") {
      for (const name of Object.keys(step.headers ?? {})) {
        if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
          errors.push(`/steps/${i}/headers: "${name}" can't be set by a plan`);
        }
      }
      if (step.path.split("/").some((seg) => seg === ".." || seg === ".")) {
        errors.push(`/steps/${i}/path: dot segments aren't allowed`);
      }
      if (step.body !== undefined && (step.method === "GET" || step.method === "DELETE")) {
        errors.push(`/steps/${i}/body: ${step.method} requests can't have a body`);
      }
    }
  });

  return errors.length ? { ok: false, errors } : { ok: true, plan };
}

export interface ShardLoad {
  index: number;
  /** k6 ramping-arrival-rate values, per minute so every split is an exact integer. */
  startRatePerMin: number;
  stages: { durationSec: number; targetPerMin: number }[];
  preAllocatedVUs: number;
  maxVUs: number;
}

/**
 * The slice of the load one shard generates. Rates are expressed per minute: rps * 60 is
 * divisible by 1, 2, 3 and 4, so the shards always sum to exactly the planned rate. VUs are
 * split with the remainder going to the first shards, so they sum to exactly maxVUs.
 */
export function shardLoad(plan: Plan, index: number): ShardLoad {
  const n = plan.shards;
  if (!Number.isInteger(index) || index < 0 || index >= n) {
    throw new RangeError(`shard index ${index} out of range for ${n} shards`);
  }
  const perMin = (rps: number) => (rps * 60) / n;
  const maxVUs = Math.floor(plan.load.maxVUs / n) + (index < plan.load.maxVUs % n ? 1 : 0);
  return {
    index,
    startRatePerMin: perMin(plan.load.startRps),
    stages: plan.load.stages.map((s) => ({ durationSec: s.durationSec, targetPerMin: perMin(s.targetRps) })),
    preAllocatedVUs: Math.max(1, Math.ceil(maxVUs / 4)),
    maxVUs,
  };
}

/** Human label for a step, used in results tables and the AI report. */
export function stepLabel(step: PlanStep): string {
  return step.kind === "http" ? `${step.method} ${step.path}` : `tool ${step.tool}`;
}
