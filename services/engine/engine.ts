import type { EngineStep } from "@lt/shared/contracts";
import { handler as renderScript } from "./render-script";
import { handler as mergeRun } from "./merge-run";
import { handler as markComplete } from "./mark-complete";
import { handler as cleanup } from "./cleanup";
import { handler as savePlan } from "./save-plan";
import { handler as markPlanFailed } from "./mark-plan-failed";

type Fn = (input: any) => Promise<unknown>;
export interface EngineHandlers {
  "render-script": Fn;
  "merge-run": Fn;
  "mark-complete": Fn;
  cleanup: Fn;
  "save-plan": Fn;
  "mark-plan-failed": Fn;
}

/** One Lambda for the in-VPC engine steps. Errors from a step propagate unwrapped (Step Functions matches on name). */
export function makeHandler(h: EngineHandlers) {
  return async (event: EngineStep): Promise<unknown> => {
    const step = (event as { step?: unknown } | undefined)?.step;
    if (typeof step !== "string" || !Object.hasOwn(h, step)) throw new Error(`lt-engine: unknown step ${String(step)}`);
    return h[step as keyof EngineHandlers](event.input);
  };
}

export const handler = makeHandler({
  "render-script": renderScript,
  "merge-run": mergeRun,
  "mark-complete": markComplete,
  cleanup,
  "save-plan": savePlan,
  "mark-plan-failed": markPlanFailed,
});
