import { describe, expect, it, vi } from "vitest";
import { makeHandler } from "./ai";

const STEPS = ["discovery", "planner", "reporter"] as const;

function setup() {
  const fns = Object.fromEntries(STEPS.map((s) => [s, vi.fn(async () => s)])) as unknown as Record<(typeof STEPS)[number], ReturnType<typeof vi.fn> & ((i: any) => Promise<unknown>)>;
  return { fns, handler: makeHandler(fns) };
}

describe("lt-ai dispatcher", () => {
  it.each(STEPS)("routes %s with event.input", async (step) => {
    const { fns, handler } = setup();
    const input = { testId: "t" };
    expect(await handler({ step, input } as never)).toBe(step);
    expect(fns[step]).toHaveBeenCalledWith(input);
    for (const o of STEPS.filter((x) => x !== step)) expect(fns[o]).not.toHaveBeenCalled();
  });
  it("throws on an unknown step", async () => {
    const { handler } = setup();
    await expect(handler({ step: "nope", input: {} } as never)).rejects.toThrow("unknown step");
    await expect(handler({} as never)).rejects.toThrow("unknown step");
  });
  it("keeps error names (LlmError)", async () => {
    const { fns, handler } = setup();
    fns.planner!.mockRejectedValueOnce(Object.assign(new Error("x"), { name: "LlmError" }));
    await expect(handler({ step: "planner", input: {} } as never)).rejects.toMatchObject({ name: "LlmError" });
  });
});
