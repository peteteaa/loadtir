import { describe, expect, it } from "vitest";
import { CAPS, validatePlan } from "@lt/shared/plan";
import { starterPlan } from "../api/plans";
import { addStepToPlanText, httpStepTemplate, isValidStepPath, mcpStepTemplate, stepId } from "./stepTemplate";

const none = () => new Set<string>();

describe("stepId", () => {
  it("builds ids from method and path", () => {
    expect(stepId("POST", "/api/pizza", none())).toBe("post_api_pizza");
    expect(stepId("GET", "/", none())).toBe("get_root");
    expect(stepId("GET", "/products/{id}", none())).toBe("get_products_id");
  });
  it("avoids collisions", () => {
    const taken = new Set(["get_x", "get_x_2"]);
    expect(stepId("GET", "/x", taken)).toBe("get_x_3");
  });
  it("truncates to 32 chars, also with a suffix", () => {
    const long = "/" + "a".repeat(60);
    const id = stepId("GET", long, none());
    expect(id).toHaveLength(32);
    const id2 = stepId("GET", long, new Set([id]));
    expect(id2).toHaveLength(32);
    expect(id2.endsWith("_2")).toBe(true);
    expect(/^[a-z][a-z0-9_]{0,31}$/.test(id2)).toBe(true);
  });
  it("prefixes ids that do not start with a letter", () => {
    expect(mcpStepTemplate("9lives", none()).id).toBe("call_9lives");
  });
});

describe("templates", () => {
  it("adds body and headers for writes only", () => {
    for (const m of ["POST", "PUT", "PATCH"]) {
      expect(httpStepTemplate(m, "/a", none())).toMatchObject({ headers: {}, body: {}, weight: 10, kind: "http" });
    }
    for (const m of ["GET", "DELETE"]) {
      const s = httpStepTemplate(m, "/a", none());
      expect(s).not.toHaveProperty("body");
      expect(s).not.toHaveProperty("headers");
    }
  });
  it("checks paths", () => {
    expect(isValidStepPath("/a/b")).toBe(true);
    for (const p of ["a", "/a b", "/a?x=1", "/a#x", "//a"]) expect(isValidStepPath(p)).toBe(false);
  });
});

describe("addStepToPlanText", () => {
  it("appends a POST step and the plan stays valid", () => {
    const text = JSON.stringify(starterPlan("rest"));
    const r = addStepToPlanText(text, httpStepTemplate("POST", "/api/pizza", new Set(["root"])));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = validatePlan(JSON.parse(r.text), { targetKind: "rest" });
    expect(v.ok).toBe(true);
    expect(JSON.parse(r.text).steps).toHaveLength(2);
  });
  it("adds an MCP step to the mcp starter plan", () => {
    const r = addStepToPlanText(JSON.stringify(starterPlan("mcp")), mcpStepTemplate("search", new Set(["example_tool"])));
    expect(r.ok).toBe(true);
    if (r.ok) expect(validatePlan(JSON.parse(r.text), { targetKind: "mcp" }).ok).toBe(true);
  });
  it("creates steps if missing", () => {
    const r = addStepToPlanText("{}", { id: "a" });
    expect(r).toEqual({ ok: true, text: JSON.stringify({ steps: [{ id: "a" }] }, null, 2) });
  });
  it("rejects bad JSON and non-objects", () => {
    const err = { ok: false, error: "Fix the JSON syntax first, then add the step" };
    expect(addStepToPlanText("{nope", {})).toEqual(err);
    expect(addStepToPlanText("[]", {})).toEqual(err);
  });
  it("enforces the step cap", () => {
    const steps = Array.from({ length: CAPS.maxSteps }, (_, i) => ({ id: `s${i}` }));
    expect(addStepToPlanText(JSON.stringify({ steps }), {})).toEqual({
      ok: false,
      error: `A plan can have at most ${CAPS.maxSteps} steps`,
    });
  });
});
