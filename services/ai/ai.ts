import type { AiStep } from "@lt/shared/contracts";
import { handler as discovery } from "./discovery";
import { handler as planner } from "./planner";
import { handler as reporter } from "./reporter";

type Fn = (input: any) => Promise<unknown>;
export interface AiHandlers {
  discovery: Fn;
  planner: Fn;
  reporter: Fn;
}

/** One Lambda for the AI steps. Errors from a step propagate unwrapped (Step Functions matches on name). */
export function makeHandler(h: AiHandlers) {
  return async (event: AiStep): Promise<unknown> => {
    const step = (event as { step?: unknown } | undefined)?.step;
    if (typeof step !== "string" || !Object.hasOwn(h, step)) throw new Error(`lt-ai: unknown step ${String(step)}`);
    return h[step as keyof AiHandlers](event.input);
  };
}

export const handler = makeHandler({ discovery, planner, reporter });
