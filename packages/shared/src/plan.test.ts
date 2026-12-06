import { describe, it, expect } from "vitest";
import {
  validatePlan,
  shardLoad,
  stepLabel,
  totalDurationSec,
  peakRps,
  type Plan,
  type PlanStep,
} from "./plan";

const httpStep = (over: Record<string, unknown> = {}) =>
  ({ id: "get_home", kind: "http", method: "GET", path: "/", weight: 1, ...over }) as unknown as PlanStep;
const mcpStep = (over: Record<string, unknown> = {}) =>
  ({ id: "call_x", kind: "mcp", tool: "search", arguments: { q: "a" }, weight: 1, ...over }) as unknown as PlanStep;

const restPlan = (over: Record<string, unknown> = {}): Plan =>
  ({
    version: 1,
    title: "rest plan",
    targetKind: "rest",
    load: { startRps: 1, stages: [{ durationSec: 60, targetRps: 10 }], maxVUs: 10 },
    shards: 1,
    steps: [httpStep()],
    ...over,
  }) as unknown as Plan;
const mcpPlan = (over: Record<string, unknown> = {}): Plan =>
  restPlan({ title: "mcp plan", targetKind: "mcp", steps: [mcpStep()], ...over });

const withLoad = (load: Record<string, unknown>) => restPlan({ load: { ...restPlan().load, ...load } });
const withStep = (over: Record<string, unknown>) => restPlan({ steps: [httpStep(over)] });
const errs = (r: ReturnType<typeof validatePlan>) => (r.ok ? [] : r.errors);

describe("validatePlan basics", () => {
  it("accepts a valid REST plan", () => expect(validatePlan(restPlan()).ok).toBe(true));
  it("accepts a valid MCP plan", () => expect(validatePlan(mcpPlan()).ok).toBe(true));

  it.each([null, "x", []])("rejects non-object input %j without throwing", (input) => {
    expect(validatePlan(input).ok).toBe(false);
  });

  it("names an unknown top-level property in the error", () => {
    const r = validatePlan({ ...restPlan(), bogusProp: 1 });
    expect(r.ok).toBe(false);
    expect(errs(r).some((e) => e.includes("bogusProp"))).toBe(true);
  });
});

describe("caps", () => {
  const stages = (n: number) => Array.from({ length: n }, () => ({ durationSec: 10, targetRps: 5 }));
  const steps = (n: number) => Array.from({ length: n }, (_, i) => httpStep({ id: `s${i}` }));
  it.each([
    ["maxVUs 200", withLoad({ maxVUs: 200 }), true],
    ["maxVUs 201", withLoad({ maxVUs: 201 }), false],
    ["startRps 500", withLoad({ startRps: 500 }), true],
    ["startRps 501", withLoad({ startRps: 501 }), false],
    ["stage targetRps 500", withLoad({ stages: [{ durationSec: 10, targetRps: 500 }] }), true],
    ["stage targetRps 501", withLoad({ stages: [{ durationSec: 10, targetRps: 501 }] }), false],
    ["shards 4", restPlan({ shards: 4 }), true],
    ["shards 5", restPlan({ shards: 5 }), false],
    ["steps 20", restPlan({ steps: steps(20) }), true],
    ["steps 21", restPlan({ steps: steps(21) }), false],
    ["stages 10", withLoad({ stages: stages(10) }), true],
    ["stages 11", withLoad({ stages: stages(11) }), false],
  ])("%s", (_name, plan, ok) => {
    expect(validatePlan(plan).ok).toBe(ok);
  });

  it("allows total duration of 600s across several stages", () => {
    const plan = withLoad({ stages: [100, 200, 300].map((d) => ({ durationSec: d, targetRps: 5 })) });
    expect(totalDurationSec(plan)).toBe(600);
    expect(validatePlan(plan).ok).toBe(true);
  });

  it("rejects total duration of 601s and mentions the cap", () => {
    const plan = withLoad({ stages: [100, 200, 301].map((d) => ({ durationSec: d, targetRps: 5 })) });
    const r = validatePlan(plan);
    expect(r.ok).toBe(false);
    expect(errs(r).some((e) => e.includes("601") && e.includes("600"))).toBe(true);
  });
});

describe("paths", () => {
  it.each(["//evil.com/x", "http://evil.com", "relative", "/a/../b", "/./a", "/a?x=1", "/a#f", "/a\\b", "/a b"])(
    "rejects %j",
    (path) => expect(validatePlan(withStep({ path })).ok).toBe(false),
  );
  it.each(["/", "/products/123", "/v1/items-list_x"])("accepts %j", (path) =>
    expect(validatePlan(withStep({ path })).ok).toBe(true),
  );
});

describe("headers", () => {
  it.each(["Host", "host", "Content-Length", "X-Forwarded-For"])("rejects forbidden header %s", (h) => {
    expect(validatePlan(withStep({ headers: { [h]: "v" } })).ok).toBe(false);
  });
  it("rejects a header value with CRLF", () => {
    expect(validatePlan(withStep({ headers: { "X-A": "a\r\nb: c" } })).ok).toBe(false);
  });
  it("rejects an invalid header name", () => {
    expect(validatePlan(withStep({ headers: { "Bad Header": "v" } })).ok).toBe(false);
  });
  it("accepts Authorization", () => {
    expect(validatePlan(withStep({ headers: { Authorization: "Bearer x" } })).ok).toBe(true);
  });
});

describe("bodies", () => {
  it.each(["GET", "DELETE"])("rejects %s with a body", (method) => {
    expect(validatePlan(withStep({ method, body: { a: 1 } })).ok).toBe(false);
  });
  it("accepts POST with a JSON object body", () => {
    expect(validatePlan(withStep({ method: "POST", body: { a: 1 } })).ok).toBe(true);
  });
});

describe("step ids", () => {
  it("rejects duplicate ids", () => {
    const r = validatePlan(restPlan({ steps: [httpStep(), httpStep()] }));
    expect(r.ok).toBe(false);
    expect(errs(r).some((e) => e.includes("duplicate"))).toBe(true);
  });
  it("rejects an invalid id", () => {
    expect(validatePlan(withStep({ id: "Bad-Id" })).ok).toBe(false);
  });
});

describe("cross-field rules", () => {
  it("rejects an http step in an mcp plan", () => {
    expect(validatePlan(mcpPlan({ steps: [httpStep()] })).ok).toBe(false);
  });
  it("rejects a REST plan against an mcp target", () => {
    expect(validatePlan(restPlan(), { targetKind: "mcp" }).ok).toBe(false);
  });
  it("accepts a matching targetKind", () => {
    expect(validatePlan(restPlan(), { targetKind: "rest" }).ok).toBe(true);
  });
  it("rejects all-zero load", () => {
    expect(validatePlan(withLoad({ startRps: 0, stages: [{ durationSec: 10, targetRps: 0 }] })).ok).toBe(false);
  });
  it("rejects maxVUs < shards", () => {
    expect(validatePlan(restPlan({ shards: 3, load: { ...restPlan().load, maxVUs: 2 } })).ok).toBe(false);
  });
});

describe("totalDurationSec / peakRps", () => {
  it("computes sum and max", () => {
    const p = withLoad({ startRps: 7, stages: [{ durationSec: 5, targetRps: 3 }, { durationSec: 6, targetRps: 9 }] });
    expect(totalDurationSec(p)).toBe(11);
    expect(peakRps(p)).toBe(9);
    expect(peakRps(withLoad({ startRps: 20 }))).toBe(20);
  });
});

describe("shardLoad", () => {
  const vusList = [1, 2, 3, 4, 7, 50, 197, 199, 200];
  const cases: [number, number][] = [];
  for (let shards = 1; shards <= 4; shards++) for (const v of vusList) if (v >= shards) cases.push([shards, v]);

  it.each(cases)("shards=%i maxVUs=%i splits exactly", (shards, maxVUs) => {
    const plan = restPlan({
      shards,
      load: {
        startRps: 37,
        stages: [
          { durationSec: 10, targetRps: 101 },
          { durationSec: 20, targetRps: 499 },
        ],
        maxVUs,
      },
    });
    const all = Array.from({ length: shards }, (_, i) => shardLoad(plan, i));
    expect(all.reduce((s, x) => s + x.maxVUs, 0)).toBe(maxVUs);
    expect(all.reduce((s, x) => s + x.startRatePerMin, 0)).toBe(37 * 60);
    plan.load.stages.forEach((st, k) => {
      expect(all.reduce((s, x) => s + x.stages[k]!.targetPerMin, 0)).toBe(st.targetRps * 60);
    });
    for (const x of all) {
      expect(Number.isInteger(x.startRatePerMin)).toBe(true);
      x.stages.forEach((s) => expect(Number.isInteger(s.targetPerMin)).toBe(true));
      expect(x.preAllocatedVUs).toBeGreaterThanOrEqual(1);
      expect(x.preAllocatedVUs).toBeLessThanOrEqual(x.maxVUs);
    }
  });

  it.each([-1, 3, 1.5])("throws RangeError for index %s (3 shards)", (index) => {
    expect(() => shardLoad(restPlan({ shards: 3, load: { ...restPlan().load, maxVUs: 9 } }), index)).toThrow(RangeError);
  });
  it("throws RangeError for index == shards", () => {
    expect(() => shardLoad(restPlan({ shards: 2 }), 2)).toThrow(RangeError);
  });
});

describe("stepLabel", () => {
  it("labels http and mcp steps", () => {
    expect(stepLabel(httpStep({ method: "POST", path: "/x" }))).toBe("POST /x");
    expect(stepLabel(mcpStep({ tool: "search" }))).toBe("tool search");
  });
});
