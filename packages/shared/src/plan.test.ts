import { describe, it, expect } from "vitest";
import {
  validatePlan,
  planNeedsToken,
  checkAuthToken,
  shardLoad,
  stepLabel,
  totalDurationSec,
  peakRps,
  totalPeakRps,
  isPerStep,
  splitStepVUs,
  withRateScope,
  withPeakRps,
  shardsFor,
  CAPS,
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
    [`maxVUs ${CAPS.maxVUs}`, withLoad({ maxVUs: CAPS.maxVUs }), true],
    [`maxVUs ${CAPS.maxVUs + 1}`, withLoad({ maxVUs: CAPS.maxVUs + 1 }), false],
    [`startRps ${CAPS.maxRps}`, withLoad({ startRps: CAPS.maxRps }), true],
    [`startRps ${CAPS.maxRps + 1}`, withLoad({ startRps: CAPS.maxRps + 1 }), false],
    [`stage targetRps ${CAPS.maxRps}`, withLoad({ stages: [{ durationSec: 10, targetRps: CAPS.maxRps }] }), true],
    [`stage targetRps ${CAPS.maxRps + 1}`, withLoad({ stages: [{ durationSec: 10, targetRps: CAPS.maxRps + 1 }] }), false],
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
  it.each(["Bad Header", "X-A:b", "X\"A", ""])("rejects the invalid header name %j", (h) => {
    expect(validatePlan(withStep({ headers: { [h]: "v" } })).ok).toBe(false);
  });
  it.each(["api_key", "X-Api.Version", "x_request_id"])("accepts the header name %s (underscores and dots are legal)", (h) => {
    expect(validatePlan(withStep({ headers: { [h]: "v" } })).ok).toBe(true);
  });
  it("accepts Authorization", () => {
    expect(validatePlan(withStep({ headers: { Authorization: "Bearer x" } })).ok).toBe(true);
  });
});

describe("auth token placeholder", () => {
  const auth = { instructions: "Log in to get a token, then send it as Authorization: Token <value>.", tokenRequest: { method: "POST", path: "/api/users/token/login", body: { username: "<USERNAME>", password: "<PASSWORD>" }, tokenField: "token" } };
  it("accepts {{token}} in headers and query, with an auth block", () => {
    const p = restPlan({ auth, steps: [httpStep({ headers: { Authorization: "Token {{token}}" }, query: { key: "{{token}}" } })] });
    expect(errs(validatePlan(p))).toEqual([]);
    expect(planNeedsToken(p)).toBe(true);
    expect(planNeedsToken(restPlan())).toBe(false);
  });
  it("rejects any other placeholder, and placeholders in bodies", () => {
    expect(errs(validatePlan(withStep({ headers: { Authorization: "Bearer {{secret}}" } })))[0]).toMatch(/only placeholder allowed is \{\{token\}\}/);
    expect(errs(validatePlan(withStep({ query: { k: "{{ token }}" } })))[0]).toMatch(/only placeholder/);
    expect(errs(validatePlan(withStep({ method: "POST", body: { t: "{{token}}" } })))[0]).toMatch(/placeholders aren't allowed in a body/);
  });
  it("checks the token request: path, method/body, field and body shape", () => {
    const tr = (over: Record<string, unknown>) => restPlan({ auth: { ...auth, tokenRequest: { ...auth.tokenRequest, ...over } } });
    expect(validatePlan(tr({ path: "https://evil.example/x" })).ok).toBe(false);
    expect(validatePlan(tr({ path: "/a/../b" })).ok).toBe(false);
    expect(errs(validatePlan(tr({ method: "GET" })))[0]).toMatch(/GET token request can't have a body/);
    expect(validatePlan(tr({ tokenField: "data.access_token" })).ok).toBe(true);
    expect(validatePlan(tr({ tokenField: "a;rm -rf /" })).ok).toBe(false);
    expect(validatePlan(tr({ body: { "bad key": "x" } })).ok).toBe(false);
    expect(validatePlan(tr({ body: { k: "line\nbreak" } })).ok).toBe(false);
    expect(validatePlan(restPlan({ auth: { instructions: "" } })).ok).toBe(false);
  });
  it("checkAuthToken: required, printable, single line, bounded", () => {
    expect(checkAuthToken("abc123")).toBeNull();
    expect(checkAuthToken("  ")).toMatch(/required/);
    expect(checkAuthToken(undefined)).toMatch(/required/);
    expect(checkAuthToken("a\nb")).toMatch(/single line/);
    expect(checkAuthToken("x".repeat(4097))).toMatch(/4096/);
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

describe("rateScope perStep", () => {
  const steps = (n: number) => Array.from({ length: n }, (_, i) => httpStep({ id: `s${i}` }));
  const perStepPlan = (n: number, rps: number, over: Record<string, unknown> = {}) =>
    restPlan({ steps: steps(n), load: { startRps: rps, stages: [{ durationSec: 10, targetRps: rps }], maxVUs: 50, rateScope: "perStep", ...over } });

  it.each(["total", "perStep"])("schema accepts %s", (v) => expect(validatePlan(withLoad({ rateScope: v })).ok).toBe(true));
  it.each(["each", "", 1, null])("schema rejects %j", (v) => expect(validatePlan(withLoad({ rateScope: v })).ok).toBe(false));

  it("totalPeakRps multiplies by step count only in perStep mode", () => {
    expect(isPerStep(perStepPlan(4, 100))).toBe(true);
    expect(peakRps(perStepPlan(4, 100))).toBe(100);
    expect(totalPeakRps(perStepPlan(4, 100))).toBe(400);
    expect(totalPeakRps({ ...perStepPlan(4, 100), load: { ...perStepPlan(4, 100).load, rateScope: "total" } })).toBe(100);
    expect(totalPeakRps(restPlan({ steps: steps(4) }))).toBe(10);
  });

  describe("withRateScope keeps the rate and changes what it applies to", () => {
    const shared5 = (rps: number, over: Record<string, unknown> = {}) =>
      restPlan({ steps: steps(5), shards: 1, load: { startRps: 0, stages: [{ durationSec: 30, targetRps: rps }, { durationSec: 60, targetRps: rps }], maxVUs: 40 }, ...over });

    it("100 rps split across 5 endpoints becomes 100 rps on each (500 total), and back", () => {
      const shared = shared5(100);
      const each = withRateScope(shared, "perStep");
      expect(isPerStep(each)).toBe(true);
      expect(each.load.startRps).toBe(0);
      expect(each.load.stages.map((s) => s.targetRps)).toEqual([100, 100]);
      expect(peakRps(each)).toBe(100);
      expect(totalPeakRps(each)).toBe(500);
      expect(validatePlan(each).ok).toBe(true);

      const back = withRateScope(each, "total");
      expect(back.load.rateScope).toBeUndefined();
      expect(back.load.stages.map((s) => s.targetRps)).toEqual([100, 100]);
      expect(totalPeakRps(back)).toBe(100);
      expect(back).toEqual(shared);
    });
    it("sizes shards and VUs for the new total", () => {
      const each = withRateScope(shared5(100), "perStep");
      expect(each.shards).toBe(shardsFor(500));
      expect(each.shards).toBe(2);
      expect(each.load.maxVUs).toBe(200); // 40 × 5
      const big = withRateScope(shared5(100, { load: { startRps: 0, stages: [{ durationSec: 10, targetRps: 100 }], maxVUs: 150 } }), "perStep");
      expect(big.load.maxVUs).toBe(CAPS.maxVUs); // 150 × 5, capped
      const small = withRateScope(shared5(10, { load: { startRps: 0, stages: [{ durationSec: 10, targetRps: 10 }], maxVUs: 2 } }), "perStep");
      expect(small.shards).toBe(1);
      expect(small.load.maxVUs).toBe(10); // 2 × 5
      expect(validatePlan(small).ok).toBe(true);
    });
    it("raises maxVUs to the shards × steps minimum per-endpoint mode needs", () => {
      const shared = restPlan({ steps: steps(4), shards: 2, load: { startRps: 0, stages: [{ durationSec: 10, targetRps: 50 }], maxVUs: 1 } });
      expect(withRateScope(shared, "perStep").load.maxVUs).toBe(8);
      expect(validatePlan(withRateScope(shared, "perStep")).ok).toBe(true);
    });
    it("trims shards to what the smaller total needs when going back to split", () => {
      const each = perStepPlan(4, 100, { maxVUs: 160 });
      const shared = withRateScope({ ...each, shards: 4 }, "total");
      expect(shared.shards).toBe(1);
      expect(shared.load.maxVUs).toBe(40);
      expect(validatePlan(shared).ok).toBe(true);
    });
    it("can go over the rps cap, which validatePlan rejects", () => {
      const each = withRateScope(shared5(250), "perStep");
      expect(totalPeakRps(each)).toBe(1250);
      expect(validatePlan(each).ok).toBe(false);
    });
    it("leaves a plan alone when it's already in that mode", () => {
      const p = perStepPlan(3, 10);
      expect(withRateScope(p, "perStep")).toBe(p);
    });
  });

  describe("withPeakRps sets the rate and keeps the ramp's shape", () => {
    const ramp = (over: Record<string, unknown> = {}) =>
      restPlan({ steps: steps(5), shards: 1, load: { startRps: 0, stages: [{ durationSec: 30, targetRps: 25 }, { durationSec: 60, targetRps: 50 }], maxVUs: 20 }, ...over });

    it("scales every stage so the peak is exactly the new rate", () => {
      const p = withPeakRps(ramp(), 100);
      expect(p.load.startRps).toBe(0);
      expect(p.load.stages.map((s) => s.targetRps)).toEqual([50, 100]);
      expect(peakRps(p)).toBe(100);
      expect(p.load.maxVUs).toBe(40);
      expect(validatePlan(p).ok).toBe(true);
    });
    it("keeps a nonzero rate at least 1 when scaling down", () => {
      const p = withPeakRps(ramp({ load: { startRps: 2, stages: [{ durationSec: 10, targetRps: 100 }], maxVUs: 20 } }), 10);
      expect(p.load.startRps).toBe(1);
      expect(peakRps(p)).toBe(10);
    });
    it("sizes shards for the new total, counting every endpoint in per-endpoint mode", () => {
      expect(withPeakRps(ramp(), 400).shards).toBe(shardsFor(400));
      const each = withPeakRps(ramp({ load: { startRps: 0, stages: [{ durationSec: 10, targetRps: 20 }], maxVUs: 10, rateScope: "perStep" } }), 200);
      expect(totalPeakRps(each)).toBe(1000);
      expect(each.shards).toBe(4);
      expect(each.load.maxVUs).toBeGreaterThanOrEqual(4 * 5);
      expect(validatePlan(each).ok).toBe(true);
      const down = withPeakRps(each, 10);
      expect(down.shards).toBe(1);
      expect(validatePlan(down).ok).toBe(true);
    });
    it("leaves the plan alone when the rate is unchanged", () => {
      const p = ramp();
      expect(withPeakRps(p, 50)).toBe(p);
    });
    it("can go over the cap, which validatePlan rejects", () => {
      const each = withPeakRps(ramp({ load: { startRps: 0, stages: [{ durationSec: 10, targetRps: 20 }], maxVUs: 10, rateScope: "perStep" } }), CAPS.maxRps / 5 + 1);
      expect(validatePlan(each).ok).toBe(false);
    });
  });

  it("caps the total: 5 x 250 rejected, 5 x 240 ok", () => {
    const bad = validatePlan(perStepPlan(5, 250));
    expect(bad.ok).toBe(false);
    expect(errs(bad).join(" ")).toContain(`5 endpoints × 250 rps = 1250 rps total, over the ${CAPS.maxRps} rps limit`);
    expect(validatePlan(perStepPlan(5, 240)).ok).toBe(true);
  });

  it("requires maxVUs >= shards x steps", () => {
    const bad = validatePlan(perStepPlan(4, 10, { maxVUs: 3 }));
    expect(bad.ok).toBe(false);
    expect(errs(bad).join(" ")).toContain("maxVUs");
    expect(validatePlan({ ...perStepPlan(4, 10, { maxVUs: 7 }), shards: 2 }).ok).toBe(false);
    expect(validatePlan({ ...perStepPlan(4, 10, { maxVUs: 8 }), shards: 2 }).ok).toBe(true);
    // total mode doesn't need it
    expect(validatePlan(restPlan({ steps: steps(4), load: { ...restPlan().load, maxVUs: 2 } })).ok).toBe(true);
  });

  it("splitStepVUs sums exactly, gives >=1 each, remainder to the first steps", () => {
    for (const [vus, n] of [[10, 3], [7, 7], [200, 20], [33, 4]] as const) {
      const split = splitStepVUs(vus, n);
      expect(split).toHaveLength(n);
      expect(split.reduce((a, s) => a + s.maxVUs, 0)).toBe(vus);
      for (const s of split) {
        expect(s.maxVUs).toBeGreaterThanOrEqual(1);
        expect(s.preAllocatedVUs).toBe(Math.max(1, Math.ceil(s.maxVUs / 4)));
      }
    }
    expect(splitStepVUs(10, 3).map((s) => s.maxVUs)).toEqual([4, 3, 3]);
    expect(() => splitStepVUs(2, 3)).toThrow(RangeError);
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
