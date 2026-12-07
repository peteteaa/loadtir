import { describe, expect, it } from "vitest";
import { AppError } from "./app-errors";
import { dataHandler, invokeData, unwrap } from "./data";
import { verifyTurnstile } from "./turnstile";
import { fakeClient } from "./testing";

describe("dataHandler", () => {
  it("wraps results, maps AppError, rethrows the rest", async () => {
    expect(await dataHandler(async () => ({ x: 1 }))(null)).toEqual({ ok: true, x: 1 });
    expect(await dataHandler(async () => { throw new AppError(409, "busy"); })(null)).toEqual({ ok: false, status: 409, error: "busy" });
    await expect(dataHandler(async () => { throw new Error("boom"); })(null)).rejects.toThrow("boom");
  });
});

describe("invokeData / unwrap", () => {
  it("returns the parsed payload and throws on FunctionError", async () => {
    const ok = fakeClient(() => ({ Payload: Buffer.from(JSON.stringify({ ok: true, a: 1 })) }));
    expect(await invokeData(ok as never, "fn", {})).toEqual({ ok: true, a: 1 });
    expect(ok.sent[0]!.input).toMatchObject({ FunctionName: "fn", InvocationType: "RequestResponse" });
    const bad = fakeClient(() => ({ FunctionError: "Unhandled", Payload: Buffer.from("{}") }));
    await expect(invokeData(bad as never, "fn", {})).rejects.toThrow();
  });
  it("unwrap throws AppError for !ok", () => {
    expect(() => unwrap({ ok: false, status: 429, error: "cap" })).toThrow(AppError);
    expect(unwrap({ ok: true, v: 2 })).toEqual({ ok: true, v: 2 });
  });
});

describe("verifyTurnstile", () => {
  const f = (success: boolean) => (async (url: any, init: any) => {
    expect(String(url)).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(String(init.body)).toBe("secret=s&response=tok");
    return new Response(JSON.stringify({ success }));
  }) as unknown as typeof fetch;
  it("returns success", async () => {
    expect(await verifyTurnstile("tok", "s", f(true))).toBe(true);
    expect(await verifyTurnstile("tok", "s", f(false))).toBe(false);
  });
  it("rejects missing or oversized tokens with 400", async () => {
    await expect(verifyTurnstile(undefined, "s", f(true))).rejects.toMatchObject({ status: 400 });
    await expect(verifyTurnstile("x".repeat(2049), "s", f(true))).rejects.toMatchObject({ status: 400 });
  });
});
