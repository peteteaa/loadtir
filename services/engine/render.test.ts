import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Plan } from "@lt/shared/plan";
import { BLOCKED_CIDRS, buildStepUrl, renderScript } from "./render";

const restPlan = (o: Partial<Plan> = {}): Plan => ({
  version: 1,
  title: "Shop mix",
  targetKind: "rest",
  shards: 3,
  load: { startRps: 7, stages: [{ durationSec: 30, targetRps: 100 }, { durationSec: 60, targetRps: 100 }], maxVUs: 199 },
  steps: [
    { id: "list", kind: "http", method: "GET", path: "/products", query: { limit: "20", q: "a b&c" }, weight: 3 },
    { id: "add", kind: "http", method: "POST", path: "/cart/items", body: { productId: 1 }, weight: 1, expectStatus: [201] },
  ],
  ...o,
});
const shop = { kind: "rest" as const, baseUrl: "https://shop.example.com/api" };

describe("buildStepUrl", () => {
  const base = new URL("https://shop.example.com/api");
  it("joins the base path and the step path, and encodes the query", () => {
    expect(buildStepUrl(base, "/products/1")).toBe("https://shop.example.com/api/products/1");
    expect(buildStepUrl(base, "/s", { q: "a b&c", n: "1" })).toBe("https://shop.example.com/api/s?q=a+b%26c&n=1");
    expect(buildStepUrl(new URL("https://h.example.com"), "/")).toBe("https://h.example.com/");
  });
  it.each(["//evil.com/x", "/%2e%2e/admin", "/%2E%2E/%2e%2e/x", "relative"])("refuses %s", (p) => {
    expect(() => buildStepUrl(base, p)).toThrow();
  });
  it("keeps '@' and encoded slashes on the target's own origin", () => {
    expect(new URL(buildStepUrl(base, "/@evil.com")).origin).toBe("https://shop.example.com");
    expect(new URL(buildStepUrl(base, "/a%2F%2Fevil.com")).origin).toBe("https://shop.example.com");
  });
});

describe("renderScript", () => {
  it("embeds one load slice per shard, the built URLs, and the safety options", () => {
    const { script, shards, durationSec } = renderScript(restPlan(), shop);
    expect(shards).toBe(3);
    expect(durationSec).toBe(90);
    expect(script).toContain('"url":"https://shop.example.com/api/products?limit=20&q=a+b%26c"');
    expect(script).toContain("maxRedirects: 0");
    for (const cidr of ["169.254.0.0/16", "10.0.0.0/8", "127.0.0.0/8", "fc00::/7"]) expect(script).toContain(cidr);
    expect(BLOCKED_CIDRS).toContain("169.254.0.0/16");
    const loads = JSON.parse(script.match(/^const LOADS = (.*);$/m)![1]!);
    expect(loads).toHaveLength(3);
  });

  it("declares a counter per step and error reason, and the reason function", () => {
    const { script } = renderScript(restPlan(), shop);
    expect(script).toContain('new Counter("lt_er_" + s.id + "_" + reason)');
    expect(script).toContain("function httpErrorReason(status, errorCode)");
    expect(script).toContain('"http_401"');
    expect(script).toContain('"mcp_tool_error"');
    expect(script).toContain("errorReasons");
  });

  describe("rateScope perStep", () => {
    const perStepPlan = () =>
      restPlan({
        shards: 2,
        load: { startRps: 10, stages: [{ durationSec: 30, targetRps: 50 }], maxVUs: 11, rateScope: "perStep" },
        steps: [
          { id: "a", kind: "http", method: "GET", path: "/a", weight: 90 },
          { id: "b", kind: "http", method: "GET", path: "/b", weight: 1 },
          { id: "c", kind: "http", method: "GET", path: "/c", weight: 1 },
        ],
      });
    it("emits one scenario per step at the full shard rate, with VU shares, exec and an exported function", () => {
      const { script } = renderScript(perStepPlan(), shop);
      const loads = JSON.parse(script.match(/^const LOADS = (.*);$/m)![1]!);
      // Each shard carries half of the configured per-step rate (not divided by 3 steps).
      expect(loads[0].startRatePerMin).toBe((10 * 60) / 2);
      expect(loads[0].stages[0].targetPerMin).toBe((50 * 60) / 2);
      for (const l of loads) {
        expect(l.stepVUs.reduce((a: number, s: { maxVUs: number }) => a + s.maxVUs, 0)).toBe(l.maxVUs);
      }
      expect(loads[0].maxVUs + loads[1].maxVUs).toBe(11);
      for (const id of ["a", "b", "c"]) expect(script).toContain(`"step_${id}": {`);
      expect(script.match(/exec: "perStep"/g)).toHaveLength(3);
      expect(script).toContain('import exec from "k6/execution"');
      expect(script).toContain("export function perStep()");
      expect(script).toContain("exec.scenario.name");
      expect(script).not.toContain("export default");
      expect(script).not.toContain("run(pick())");
    });
    it("total mode (absent or explicit) is unchanged: one load scenario and a round-robin default export", () => {
      for (const p of [restPlan(), restPlan({ load: { ...restPlan().load, rateScope: "total" } })]) {
        const { script } = renderScript(p, shop);
        expect(script).toContain("    load: {");
        expect(script).toContain("export default function");
        expect(script).toContain("run(pick())");
        expect(script).toContain('import exec from "k6/execution"');
        expect(script).toContain("exec.scenario.iterationInTest % STEPS.length");
        expect(script).not.toContain("Math.random");
        expect(script).not.toContain("TOTAL_W");
        expect(script).not.toContain("perStep");
      }
    });
  });

  it("refuses invalid plans, kind mismatches and private base URLs", () => {
    expect(() => renderScript(restPlan({ shards: 9 }), shop)).toThrow(/invalid plan/);
    expect(() => renderScript(restPlan(), { kind: "mcp", baseUrl: "https://m.example.com/mcp" })).toThrow(/invalid plan/);
    for (const baseUrl of ["http://127.0.0.1:8080", "http://169.254.169.254/latest", "http://localhost", "ftp://x.example.com"]) {
      expect(() => renderScript(restPlan(), { kind: "rest", baseUrl })).toThrow();
    }
  });

  it("only drops the IP blocklist for test renders that ask for it", () => {
    const { script } = renderScript(restPlan(), { kind: "rest", baseUrl: "http://127.0.0.1:9" }, { allowPrivateNetworks: true });
    expect(script).not.toContain("blacklistIPs:");
    expect(script).toContain("maxRedirects: 0");
  });

  it("escapes U+2028/U+2029 so the script parses in k6's JS engine", () => {
    const { script } = renderScript(restPlan({ title: "a\u2028b\u2029c" }), shop);
    expect(script).not.toMatch(/[\u2028\u2029]/);
  });

  describe("auth token", () => {
    const tokenPlan = () =>
      restPlan({
        steps: [
          { id: "me", kind: "http", method: "GET", path: "/me", headers: { Authorization: "Bearer {{token}}", "X-Plain": "x" }, query: { api_key: "{{token}}" }, weight: 1 },
        ],
      });
    it("substitutes into header and query values, escaped as JS string content", () => {
      const token = 'a"b\\c\nd</script>$&';
      const { script } = renderScript(tokenPlan(), shop, { authToken: token });
      expect(script).toContain(JSON.stringify("Bearer " + token));
      expect(script).toContain("api_key=" + encodeURIComponent(token).replaceAll("%20", "+"));
      expect(script).not.toContain("{{token}}");
      // The STEPS literal still parses as data and round-trips the exact value.
      const steps = JSON.parse(/const STEPS = (.*);\n/.exec(script)![1]!);
      expect(steps[0].headers).toEqual({ Authorization: "Bearer " + token, "X-Plain": "x" });
    });
    it("throws when the plan needs a token and none is given", () => {
      expect(() => renderScript(tokenPlan(), shop)).toThrow(/auth token/);
      expect(() => renderScript(tokenPlan(), shop, { authToken: "" })).toThrow(/auth token/);
    });
    it("leaves plans without the placeholder alone", () => {
      expect(renderScript(restPlan(), shop, { authToken: "secret-token" }).script).not.toContain("secret-token");
    });
  });

  it("sets JSON content type for bodies unless the step set one", () => {
    const { script } = renderScript(
      restPlan({
        steps: [
          { id: "a", kind: "http", method: "POST", path: "/a", body: { x: 1 }, weight: 1 },
          { id: "b", kind: "http", method: "POST", path: "/b", body: "raw", headers: { "content-type": "text/plain" }, weight: 1 },
        ],
      }),
      shop,
    );
    const steps = JSON.parse(script.match(/^const STEPS = (.*);$/m)![1]!);
    expect(steps[0].headers).toEqual({ "Content-Type": "application/json" });
    expect(steps[0].body).toBe('{"x":1}');
    expect(steps[1].headers).toEqual({ "content-type": "text/plain" });
  });
});

// k6 parses the script and resolves options per shard without sending traffic.
const hasK6 = (() => {
  try {
    execFileSync("k6", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasK6)("k6 inspect", () => {
  it("accepts every shard, and the shards add up exactly to the plan", () => {
    const plan = restPlan();
    const dir = mkdtempSync(join(tmpdir(), "lt-render-"));
    const file = join(dir, "script.js");
    writeFileSync(file, renderScript(plan, shop).script);
    let vus = 0;
    let start = 0;
    let target = 0;
    for (let i = 0; i < plan.shards; i++) {
      const opts = JSON.parse(execFileSync("k6", ["inspect", "-e", `LT_SHARD=${i}`, file], { encoding: "utf8" }));
      const sc = opts.scenarios.load;
      expect(opts.maxRedirects).toBe(0);
      expect(opts.blacklistIPs).toHaveLength(BLOCKED_CIDRS.length);
      vus += sc.maxVUs;
      start += sc.startRate;
      target += sc.stages[0].target;
    }
    expect(vus).toBe(plan.load.maxVUs);
    expect(start).toBe(plan.load.startRps * 60);
    expect(target).toBe(plan.load.stages[0]!.targetRps * 60);
    expect(() => execFileSync("k6", ["inspect", "-e", `LT_SHARD=${plan.shards}`, file], { stdio: "pipe" })).toThrow();
  });

  it("perStep: one scenario per step, each at the full shard rate, VUs summing to the shard's", () => {
    const plan = restPlan({
      shards: 2,
      load: { startRps: 10, stages: [{ durationSec: 30, targetRps: 50 }], maxVUs: 11, rateScope: "perStep" },
      steps: ["a", "b", "c"].map((id) => ({ id, kind: "http" as const, method: "GET" as const, path: `/${id}`, weight: 1 })),
    });
    const dir = mkdtempSync(join(tmpdir(), "lt-render-"));
    const file = join(dir, "script.js");
    writeFileSync(file, renderScript(plan, shop).script);
    let totalVUs = 0;
    for (let i = 0; i < 2; i++) {
      const opts = JSON.parse(execFileSync("k6", ["inspect", "-e", `LT_SHARD=${i}`, file], { encoding: "utf8" }));
      expect(Object.keys(opts.scenarios).sort()).toEqual(["step_a", "step_b", "step_c"]);
      for (const sc of Object.values(opts.scenarios) as Array<{ exec: string; startRate: number; maxVUs: number; stages: { target: number }[] }>) {
        expect(sc.exec).toBe("perStep");
        expect(sc.startRate).toBe((10 * 60) / 2);
        expect(sc.stages[0]!.target).toBe((50 * 60) / 2);
        totalVUs += sc.maxVUs;
      }
    }
    expect(totalVUs).toBe(11);
  });
});
