import { describe, expect, it, vi } from "vitest";
import { apiEvent } from "../lib/testing";
import { makeHandler } from "./api";

function setup() {
  const fns = {
    targets: vi.fn(async () => "targets"),
    tests: vi.fn(async () => "tests"),
    runs: vi.fn(async () => "runs"),
    testsInsert: vi.fn(async () => "tests-insert"),
    runsCreate: vi.fn(async () => "runs-create"),
  };
  return { fns, handler: makeHandler(fns) };
}

describe("lt-api dispatcher", () => {
  it.each([
    ["GET", "/targets", "targets"],
    ["DELETE", "/targets/{id}", "targets"],
    ["GET", "/tests", "tests"],
    ["GET", "/tests/{id}", "tests"],
    ["PUT", "/tests/{id}/plan", "tests"],
    ["GET", "/runs/{id}", "runs"],
    ["GET", "/runs/{id}/results", "runs"],
    ["POST", "/tests", "tests"],
    ["POST", "/tests/{id}/runs", "tests"],
  ] as const)("%s %s -> %s", async (method, resource, want) => {
    const { fns, handler } = setup();
    const ev = apiEvent({ method, resource, id: "x" });
    expect(await handler(ev)).toBe(want);
    expect((fns as any)[want]).toHaveBeenCalledWith(ev);
  });

  it("routes action events to the data handlers with the request", async () => {
    const { fns, handler } = setup();
    const a = { caller: { sub: "s", email: "e" }, targetId: "t", goal: "g" };
    expect(await handler({ action: "tests-insert", request: a })).toBe("tests-insert");
    expect(fns.testsInsert).toHaveBeenCalledWith(a);
    const b = { caller: { sub: "s", email: "e" }, testId: "t" };
    expect(await handler({ action: "runs-create", request: b })).toBe("runs-create");
    expect(fns.runsCreate).toHaveBeenCalledWith(b);
  });

  it("throws on unrecognized events", async () => {
    const { handler } = setup();
    await expect(handler({ foo: 1 } as never)).rejects.toThrow("lt-api: unrecognized event");
    await expect(handler({ action: "nope" } as never)).rejects.toThrow("lt-api: unrecognized event");
    await expect(handler(apiEvent({ method: "GET", resource: "/other" }))).rejects.toThrow("lt-api: unrecognized event");
  });

  it("keeps error names", async () => {
    const { fns, handler } = setup();
    fns.runs.mockRejectedValueOnce(Object.assign(new Error("x"), { name: "Boom" }));
    await expect(handler(apiEvent({ method: "GET", resource: "/runs/{id}" }))).rejects.toMatchObject({ name: "Boom" });
  });
});
