import { CAPS } from "@lt/shared/plan";

const MAX_ID = 32;

function words(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function uniqueId(base: string, taken: Set<string>, fallbackPrefix: string): string {
  let b = base.slice(0, MAX_ID).replace(/_+$/, "");
  if (!/^[a-z]/.test(b)) b = `${fallbackPrefix}${b}`.slice(0, MAX_ID).replace(/_+$/, "");
  if (!taken.has(b)) return b;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const candidate = `${b.slice(0, MAX_ID - suffix.length).replace(/_+$/, "")}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Plan step id like "post_api_pizza": matches ^[a-z][a-z0-9_]{0,31}$ and is not in `taken`. */
export function stepId(method: string, path: string, taken: Set<string>): string {
  const p = words(path) || "root";
  return uniqueId(`${words(method)}_${p}`, taken, "step_");
}

export interface HttpStepTemplate {
  id: string;
  kind: "http";
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  weight: number;
}

export function httpStepTemplate(method: string, path: string, taken: Set<string>): HttpStepTemplate {
  const step: HttpStepTemplate = { id: stepId(method, path, taken), kind: "http", method, path, weight: 10 };
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    step.headers = {};
    step.body = {};
  }
  return step;
}

export function mcpStepTemplate(tool: string, taken: Set<string>) {
  return {
    id: uniqueId(words(tool), taken, "call_"),
    kind: "mcp" as const,
    tool,
    arguments: {},
    weight: 10,
  };
}

/** Same rule the plan schema uses for http paths. */
export function isValidStepPath(path: string): boolean {
  return /^\/(?!\/)[^\s\\?#]*$/.test(path);
}

export function takenIds(text: string): Set<string> {
  try {
    const plan = JSON.parse(text) as { steps?: unknown };
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];
    return new Set(steps.map((s) => (s as { id?: unknown })?.id).filter((x): x is string => typeof x === "string"));
  } catch {
    return new Set();
  }
}

export type AddStepResult = { ok: true; text: string } | { ok: false; error: string };

export function addStepToPlanText(text: string, step: object): AddStepResult {
  const syntax = { ok: false as const, error: "Fix the JSON syntax first, then add the step" };
  let plan: unknown;
  try {
    plan = JSON.parse(text);
  } catch {
    return syntax;
  }
  if (typeof plan !== "object" || plan === null || Array.isArray(plan)) return syntax;
  const obj = plan as { steps?: unknown };
  if (obj.steps === undefined) obj.steps = [];
  if (!Array.isArray(obj.steps)) return syntax;
  if (obj.steps.length >= CAPS.maxSteps) return { ok: false, error: `A plan can have at most ${CAPS.maxSteps} steps` };
  obj.steps.push(step);
  return { ok: true, text: JSON.stringify(plan, null, 2) };
}
