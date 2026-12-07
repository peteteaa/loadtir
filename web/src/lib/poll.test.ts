import { describe, expect, it } from "vitest";
import { startPolling, type PollEnv, type PollResult } from "./poll";

function fakeEnv() {
  let hidden = false;
  let vis: (() => void) | null = null;
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const env: PollEnv = {
    setTimeout: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimeout: (h) => void ((h as { live: boolean } | undefined) && ((h as { live: boolean }).live = false)),
    isHidden: () => hidden,
    onVisibility: (fn) => ((vis = fn), () => void (vis = null)),
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return {
    env,
    timers,
    flush,
    setHidden(h: boolean) {
      hidden = h;
      vis?.();
    },
    /** Fires the most recent live timer. */
    async fire() {
      const t = [...timers].reverse().find((x) => x.live)!;
      t.live = false;
      t.fn();
      await flush();
    },
    hasListener: () => vis !== null,
  };
}

describe("startPolling", () => {
  it("backs off, resets on key change, stops on terminal", async () => {
    const f = fakeEnv();
    const seq: PollResult[] = [{ key: "a" }, { key: "a" }, { key: "a" }, { key: "b" }, "stop"];
    let n = 0;
    startPolling(async () => seq[n++]!, {}, f.env);
    await f.flush();
    expect(f.timers.map((t) => t.ms)).toEqual([2000]);
    await f.fire();
    await f.fire();
    expect(f.timers.map((t) => t.ms)).toEqual([2000, 3000, 4500]);
    await f.fire(); // returns key b, resets
    expect(f.timers.at(-1)!.ms).toBe(2000);
    await f.fire(); // stop
    expect(n).toBe(5);
    expect(f.timers.length).toBe(4);
    expect(f.hasListener()).toBe(false);
  });

  it("keeps backing off on errors", async () => {
    const f = fakeEnv();
    startPolling(async () => { throw new Error("x"); }, {}, f.env);
    await f.flush();
    await f.fire();
    expect(f.timers.map((t) => t.ms)).toEqual([2000, 3000]);
  });

  it("pauses while hidden and resumes immediately on visible", async () => {
    const f = fakeEnv();
    let n = 0;
    startPolling(async () => (n++, { key: "a" }), {}, f.env);
    await f.flush();
    expect(n).toBe(1);
    f.setHidden(true);
    await f.fire(); // timer elapses while hidden: no poll
    expect(n).toBe(1);
    f.setHidden(false);
    await f.flush();
    expect(n).toBe(2);
    expect(f.timers.some((t) => t.live)).toBe(true);
  });

  it("stop() cancels", async () => {
    const f = fakeEnv();
    const stop = startPolling(async () => ({ key: "a" }), {}, f.env);
    await f.flush();
    stop();
    expect(f.timers.every((t) => !t.live)).toBe(true);
  });
});
