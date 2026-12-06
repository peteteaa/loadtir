import type { Plan, TargetKind } from "@lt/shared/plan";

/** A valid minimal plan to start hand-editing from. */
export function starterPlan(kind: TargetKind): Plan {
  const base = {
    version: 1 as const,
    title: "Hand-written plan",
    targetKind: kind,
    load: {
      startRps: 1,
      stages: [
        { durationSec: 30, targetRps: 10 },
        { durationSec: 60, targetRps: 10 },
      ],
      maxVUs: 20,
    },
    shards: 1,
  };
  return kind === "rest"
    ? { ...base, steps: [{ id: "root", kind: "http", method: "GET", path: "/", weight: 1 }] }
    : { ...base, steps: [{ id: "example_tool", kind: "mcp", tool: "example_tool", arguments: {}, weight: 1 }] };
}
