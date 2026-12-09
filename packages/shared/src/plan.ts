import { Ajv, type ErrorObject } from "ajv";

/**
 * Hard limits. The JSON schema enforces the per-field ones; validatePlan() enforces the
 * cross-field ones (total duration, VUs vs shards, step kind vs target kind). render-script
 * calls validatePlan() again before rendering, so a plan edited straight in the database
 * still can't exceed them.
 */
export const CAPS = {
  maxVUs: 600,
  maxRps: 1200,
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
  /** Not used: the rate is split evenly between steps. Kept (1..100) so older plans stay valid. */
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

/**
 * Stands in for the target's auth token in http step header and query values. The token itself
 * is typed in when a run starts and filled in only inside that run's k6 script; plans, the
 * database, Step Functions and the LLM never see it.
 */
export const TOKEN_PLACEHOLDER = "{{token}}";

/**
 * How the target authenticates, written by the planner from the spec. The AI never writes shell:
 * the web app turns `tokenRequest` into a curl command itself, always to the target's own host.
 */
export interface PlanAuth {
  /** Plain-language note: what token is needed and where it goes. */
  instructions: string;
  /** An endpoint on the target that issues tokens (a login or token route), when the spec has one. */
  tokenRequest?: {
    method: "GET" | "POST";
    /** Appended to the target's base URL, like a step path. */
    path: string;
    /** JSON body fields. Values are examples or <UPPER_SNAKE> placeholders the user replaces. */
    body?: Record<string, string>;
    /** Where the token is in the JSON response, as a dot path: "token", "data.access_token". */
    tokenField: string;
  };
}

export interface Plan {
  version: 1;
  /** Present when steps use {{token}}: how to get the token to enter at run time. */
  auth?: PlanAuth;
  title: string;
  targetKind: TargetKind;
  load: {
    startRps: number;
    stages: Stage[];
    /** Upper bound on concurrent VUs across all shards. */
    maxVUs: number;
    /**
     * What the rate means. "total" (default, also when absent): the rate is the total across all
     * steps, split evenly between them. "perStep": every step gets the full rate on its own, so the
     * total is rate x number of steps. Step weights are ignored in both modes.
     */
    rateScope?: "total" | "perStep";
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
// Real APIs use "_" and "." in header names (Swagger Petstore's `api_key`). Names reach the k6
// script JSON-encoded, so these are as safe as letters; spaces and ":" stay out.
const HEADER_NAME = "^[A-Za-z0-9_.-]{1,64}$";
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
        rateScope: { type: "string", enum: ["total", "perStep"] },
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
    auth: {
      type: "object",
      additionalProperties: false,
      required: ["instructions"],
      properties: {
        instructions: { type: "string", minLength: 1, maxLength: 500 },
        tokenRequest: {
          type: "object",
          additionalProperties: false,
          required: ["method", "path", "tokenField"],
          properties: {
            method: { enum: ["GET", "POST"] },
            path: { type: "string", minLength: 1, maxLength: 512, pattern: PATH },
            body: {
              type: "object",
              maxProperties: 10,
              propertyNames: { pattern: "^[A-Za-z0-9_.-]{1,64}$" },
              additionalProperties: { type: "string", maxLength: 200, pattern: NO_NEWLINES },
            },
            tokenField: { type: "string", pattern: "^[A-Za-z0-9_]{1,64}(\\.[A-Za-z0-9_]{1,64}){0,4}$" },
          },
        },
      },
    },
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

export function isPerStep(plan: Pick<Plan, "load">): boolean {
  return plan.load.rateScope === "perStep";
}

/** Peak rps summed over all steps: the configured peak, times the step count in perStep mode. */
export function totalPeakRps(plan: Pick<Plan, "load" | "steps">): number {
  return peakRps(plan) * (isPerStep(plan) ? plan.steps.length : 1);
}

/**
 * About one k6 shard per this many rps of total peak load (the planner follows the same rule).
 * A shard is a 1 vCPU / 2 GB Fargate task, and k6 runs this rate on one core with room to spare, so
 * maxShards × RPS_PER_SHARD = maxRps keeps the run pipeline's four-wide shard Map unchanged.
 */
export const RPS_PER_SHARD = 300;

/** Shards for a total peak rate: one per RPS_PER_SHARD rps, between 1 and the cap. */
export function shardsFor(totalRps: number): number {
  return Math.min(CAPS.maxShards, Math.max(1, Math.ceil(totalRps / RPS_PER_SHARD)));
}

/**
 * The plan with the same rate applied the other way: 100 rps split across 5 endpoints becomes
 * 100 rps on each of them (500 rps total), and back. The rate numbers don't change, so the total
 * load is multiplied or divided by the number of steps. Shards and VUs follow the total: going
 * per-endpoint raises shards to one per RPS_PER_SHARD rps and multiplies maxVUs by the step count
 * (capped, and at least shards × steps); going back trims shards to what the smaller total needs and
 * divides maxVUs again. The result can be over the rps cap (validatePlan rejects it): check
 * totalPeakRps before offering the switch.
 */
export function withRateScope(plan: Plan, scope: "total" | "perStep"): Plan {
  if (isPerStep(plan) === (scope === "perStep")) return plan;
  const n = plan.steps.length;
  const rate = peakRps(plan);
  if (scope === "perStep") {
    const shards = Math.max(plan.shards, shardsFor(rate * n));
    const maxVUs = Math.min(CAPS.maxVUs, Math.max(plan.load.maxVUs * n, shards * n));
    return { ...plan, shards, load: { ...plan.load, maxVUs, rateScope: "perStep" } };
  }
  const { rateScope: _drop, ...load } = plan.load;
  const shards = Math.min(plan.shards, shardsFor(rate));
  const maxVUs = Math.max(shards, Math.ceil(plan.load.maxVUs / n));
  return { ...plan, shards, load: { ...load, maxVUs } };
}

/**
 * The plan with its peak rate set to `rps`, keeping the ramp's shape: the start rate and every
 * stage target are scaled by rps / current peak (rounded, a nonzero rate stays at least 1), and the
 * peak lands on `rps` exactly. The rate keeps its meaning (split evenly, or on each endpoint).
 * Shards and VUs follow the new total: shards to one per RPS_PER_SHARD rps (raised when the load
 * goes up, trimmed when it goes down) and maxVUs in proportion, within the caps. The result can be
 * over the rps cap; run validatePlan before saving it.
 */
export function withPeakRps(plan: Plan, rps: number): Plan {
  const old = peakRps(plan);
  if (rps === old) return plan;
  const f = old === 0 ? 0 : rps / old;
  const scale = (r: number) => (old === 0 || r === old ? rps : r === 0 ? 0 : Math.max(1, Math.round(r * f)));
  const perStepN = isPerStep(plan) ? plan.steps.length : 1;
  const need = shardsFor(rps * perStepN);
  const shards = rps > old ? Math.max(plan.shards, need) : Math.min(plan.shards, need);
  const ratio = old === 0 ? 1 : rps / old;
  const maxVUs = Math.min(CAPS.maxVUs, Math.max(shards * perStepN, Math.ceil(plan.load.maxVUs * ratio)));
  return {
    ...plan,
    shards,
    load: {
      ...plan.load,
      startRps: scale(plan.load.startRps),
      stages: plan.load.stages.map((st) => ({ ...st, targetRps: scale(st.targetRps) })),
      maxVUs,
    },
  };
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
  if (totalPeakRps(plan) > CAPS.maxRps) {
    errors.push(
      `/load: ${plan.steps.length} endpoints × ${peakRps(plan)} rps = ${totalPeakRps(plan)} rps total, over the ${CAPS.maxRps} rps limit`,
    );
  }
  if (isPerStep(plan) && plan.load.maxVUs < plan.shards * plan.steps.length) {
    errors.push(
      `/load/maxVUs: with rateScope "perStep" every step needs at least one VU per shard, so maxVUs must be at least ${plan.shards} shards × ${plan.steps.length} steps = ${plan.shards * plan.steps.length}`,
    );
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
      for (const [where, values] of [["headers", step.headers], ["query", step.query]] as const) {
        for (const [k, v] of Object.entries(values ?? {})) {
          if (/\{\{/.test(v.replaceAll(TOKEN_PLACEHOLDER, ""))) {
            errors.push(`/steps/${i}/${where}/${k}: the only placeholder allowed is ${TOKEN_PLACEHOLDER}`);
          }
        }
      }
      if (step.body !== undefined && JSON.stringify(step.body).includes("{{")) {
        errors.push(`/steps/${i}/body: placeholders aren't allowed in a body; put ${TOKEN_PLACEHOLDER} in a header or query value`);
      }
    }
  });
  if (plan.auth?.tokenRequest?.path.split("/").some((seg) => seg === ".." || seg === ".")) {
    errors.push("/auth/tokenRequest/path: dot segments aren't allowed");
  }
  if (plan.auth?.tokenRequest?.method === "GET" && plan.auth.tokenRequest.body) {
    errors.push("/auth/tokenRequest/body: a GET token request can't have a body");
  }

  return errors.length ? { ok: false, errors } : { ok: true, plan };
}

/** True when some http step uses {{token}}, so a run needs a token typed in. */
export function planNeedsToken(plan: Pick<Plan, "steps">): boolean {
  return plan.steps.some(
    (s) => s.kind === "http" && [...Object.values(s.headers ?? {}), ...Object.values(s.query ?? {})].some((v) => v.includes(TOKEN_PLACEHOLDER)),
  );
}

/** A token typed in at run time: printable, single-line, bounded. Returns an error message or null. */
export function checkAuthToken(token: unknown): string | null {
  if (typeof token !== "string" || token.trim() === "") return "authToken: required, because this plan uses {{token}}";
  if (token.length > 4096) return "authToken: longer than 4096 characters";
  if (!/^[\x20-\x7e]+$/.test(token)) return "authToken: only printable ASCII on a single line";
  return null;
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

/**
 * perStep mode: split one shard's maxVUs across the steps. Floor share each, remainder to the
 * first steps; every step gets at least 1 (validatePlan guarantees maxVUs >= steps per shard).
 * preAllocatedVUs follows shardLoad: ceil(share / 4), at least 1.
 */
export function splitStepVUs(shardMaxVUs: number, steps: number): { preAllocatedVUs: number; maxVUs: number }[] {
  if (!Number.isInteger(steps) || steps < 1 || !Number.isInteger(shardMaxVUs) || shardMaxVUs < steps) {
    throw new RangeError(`can't split ${shardMaxVUs} VUs across ${steps} steps`);
  }
  return Array.from({ length: steps }, (_, i) => {
    const maxVUs = Math.floor(shardMaxVUs / steps) + (i < shardMaxVUs % steps ? 1 : 0);
    return { preAllocatedVUs: Math.max(1, Math.ceil(maxVUs / 4)), maxVUs };
  });
}

/** Human label for a step, used in results tables and the AI report. */
export function stepLabel(step: PlanStep): string {
  return step.kind === "http" ? `${step.method} ${step.path}` : `tool ${step.tool}`;
}
