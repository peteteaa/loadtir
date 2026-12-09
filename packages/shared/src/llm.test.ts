import { describe, expect, it, vi } from "vitest";
import { DEFAULT_GEMINI_MODELS, DEFAULT_PLANNER_MODELS, FALLBACK_RESERVE_MS, GEMINI_TIMEOUT_MS, LlmError, LlmNotConfigured, MODEL_COOLDOWN_MS, TRUNCATED_NOTE, geminiProvider, modelsFromEnv, providerFromEnv, servingSchema } from "./llm";
import { CAPS, PLAN_SCHEMA } from "./plan";

describe("providerFromEnv", () => {
  it("throws LlmNotConfigured without a key", () => {
    for (const env of [{}, { GEMINI_API_KEY: "" }, { GEMINI_API_KEY: "  " }]) {
      try {
        providerFromEnv(env);
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(LlmNotConfigured);
        expect((e as Error).name).toBe("LlmNotConfigured");
        expect((e as Error).message).toBe("No Gemini API key is configured");
      }
    }
  });
  it("returns a provider with a key", () => {
    const p = providerFromEnv({ GEMINI_API_KEY: "k" });
    expect(typeof p.generateJson).toBe("function");
  });
  it("reads GEMINI_MODEL as an ordered, comma-separated list, defaulting to Flash-Lite first", () => {
    expect(modelsFromEnv({})).toEqual([...DEFAULT_GEMINI_MODELS]);
    expect(modelsFromEnv({ GEMINI_MODEL: " , " })).toEqual([...DEFAULT_GEMINI_MODELS]);
    expect(DEFAULT_GEMINI_MODELS[0]).toMatch(/flash-lite/);
    expect(modelsFromEnv({ GEMINI_MODEL: "gemini-3.6-flash" })).toEqual(["gemini-3.6-flash"]);
    expect(modelsFromEnv({ GEMINI_MODEL: " a , b,,c " })).toEqual(["a", "b", "c"]);
  });
  it("puts Flash first for the planner, and lets GEMINI_PLANNER_MODEL, then GEMINI_MODEL, override it", () => {
    expect(modelsFromEnv({}, "planner")).toEqual([...DEFAULT_PLANNER_MODELS]);
    expect(DEFAULT_PLANNER_MODELS[0]).toMatch(/flash$/);
    expect(DEFAULT_PLANNER_MODELS.slice(1).every((m) => /flash-lite/.test(m))).toBe(true);
    expect(modelsFromEnv({ GEMINI_MODEL: "x" }, "planner")).toEqual(["x"]);
    expect(modelsFromEnv({ GEMINI_MODEL: "x", GEMINI_PLANNER_MODEL: "p1, p2" }, "planner")).toEqual(["p1", "p2"]);
    expect(modelsFromEnv({ GEMINI_MODEL: "x", GEMINI_PLANNER_MODEL: " " }, "planner")).toEqual(["x"]);
    // the planner setting doesn't leak into the other steps
    expect(modelsFromEnv({ GEMINI_PLANNER_MODEL: "p1" })).toEqual([...DEFAULT_GEMINI_MODELS]);
  });
});

describe("geminiProvider model fallback", () => {
  const err = (status: number, message: string) => Object.assign(new Error(message), { status });
  const quotaDay = err(429, '{"error":{"code":429,"details":[{"violations":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}]}}');

  it("moves to the next model on quota, overload and unknown-model errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const first of [quotaDay, err(503, "The model is overloaded."), err(404, '{"error":{"code":404,"status":"NOT_FOUND"}}')]) {
      const generateContent = vi.fn().mockRejectedValueOnce(first).mockResolvedValueOnce({ text: "from b" });
      const p = geminiProvider({ apiKey: "k", model: ["a", "b"], client: { models: { generateContent } } });
      expect(await p.generateText({ system: "s", prompt: "p" })).toBe("from b");
      expect(generateContent.mock.calls.map((c) => c[0].model)).toEqual(["a", "b"]);
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("gemini falling back: a -> b"));
  });

  it("does not try another model for other failures", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const generateContent = vi.fn().mockRejectedValue(err(400, "bad request"));
    const p = geminiProvider({ apiKey: "k", model: ["a", "b"], client: { models: { generateContent } } });
    await expect(p.generateText({ system: "s", prompt: "p" })).rejects.toMatchObject({ name: "LlmError", message: "The AI provider request failed" });
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it("throws the last model's error, still named LlmError, when every model fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const generateContent = vi.fn().mockRejectedValueOnce(err(503, "overloaded")).mockRejectedValueOnce(quotaDay);
    const p = geminiProvider({ apiKey: "k", model: ["a", "b"], client: { models: { generateContent } } });
    await expect(p.generateText({ system: "s", prompt: "p" }))
      .rejects.toMatchObject({ name: "LlmError", message: "The AI's free daily quota is used up (it resets at midnight Pacific time)" });
    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  it("doesn't start another model with under 5 s of the time limit left", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const generateContent = vi.fn().mockRejectedValue(err(503, "overloaded"));
    const p = geminiProvider({ apiKey: "k", model: ["a", "b"], client: { models: { generateContent } }, timeoutMs: 4_000 });
    await expect(p.generateText({ system: "s", prompt: "p" })).rejects.toBeInstanceOf(LlmError);
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it("moves on when a model hangs, keeping time back for the next one", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const signals: AbortSignal[] = [];
      const generateContent = vi.fn((params: any) => {
        signals.push(params.config.abortSignal);
        return params.model === "a" ? new Promise<never>(() => {}) : Promise.resolve({ text: "from b" });
      });
      const p = geminiProvider({ apiKey: "k", model: ["a", "b"], client: { models: { generateContent } } });
      const out = p.generateText({ system: "s", prompt: "p" });
      await vi.advanceTimersByTimeAsync(GEMINI_TIMEOUT_MS - FALLBACK_RESERVE_MS - 1);
      expect(generateContent).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await out).toBe("from b");
      expect(generateContent.mock.calls.map((c) => c[0].model)).toEqual(["a", "b"]);
      expect(signals[0]!.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the whole time limit when the last model hangs too", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const generateContent = vi.fn(() => new Promise<never>(() => {}));
      const p = geminiProvider({ apiKey: "k", model: ["a", "b"], client: { models: { generateContent } } });
      const out = p.generateText({ system: "s", prompt: "p" }).catch((e: unknown) => e as Error);
      await vi.advanceTimersByTimeAsync(GEMINI_TIMEOUT_MS);
      const err = (await out) as Error;
      expect(err).toBeInstanceOf(LlmError);
      expect(err.message).toBe(`The AI provider didn't answer within ${GEMINI_TIMEOUT_MS / 1000} s`);
      expect(generateContent).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries a model that just failed last, until its cooldown ends", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const cooldowns = new Map<string, number>();
      const generateContent = vi.fn().mockRejectedValueOnce(err(503, "overloaded")).mockResolvedValue({ text: "ok" });
      const mk = () => geminiProvider({ apiKey: "k", model: ["a", "b"], client: { models: { generateContent } }, cooldowns });
      const order = () => generateContent.mock.calls.map((c) => c[0].model);

      await mk().generateText({ system: "s", prompt: "p" });
      expect(order()).toEqual(["a", "b"]);
      expect(cooldowns.get("a")).toBe(Date.now() + MODEL_COOLDOWN_MS);

      generateContent.mockClear();
      await mk().generateText({ system: "s", prompt: "p" }); // a fresh provider, like the next invocation
      expect(order()).toEqual(["b"]);

      vi.advanceTimersByTime(MODEL_COOLDOWN_MS + 1);
      generateContent.mockClear();
      await mk().generateText({ system: "s", prompt: "p" });
      expect(order()).toEqual(["a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't cool a model down for a failure that isn't the model's", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const cooldowns = new Map<string, number>();
    const generateContent = vi.fn().mockRejectedValue(err(400, "bad request"));
    const p = geminiProvider({ apiKey: "k", model: ["a", "b"], client: { models: { generateContent } }, cooldowns });
    await expect(p.generateText({ system: "s", prompt: "p" })).rejects.toBeInstanceOf(LlmError);
    expect(cooldowns.size).toBe(0);
  });
});

describe("geminiProvider", () => {
  const schema = { type: "object", anyOf: [{ required: ["a"] }] };
  it("sends the JSON request shape and parses the reply", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: '{"a":1}' });
    const p = geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent } } });
    expect(await p.generateJson({ system: "sys", prompt: "hi", schema })).toEqual({ a: 1 });
    const arg = generateContent.mock.calls[0]![0];
    expect(arg.model).toBe("m");
    expect(arg.contents).toBe("hi");
    expect(arg.config.responseMimeType).toBe("application/json");
    expect(arg.config.responseJsonSchema).toEqual(schema);
    expect(arg.config.systemInstruction).toContain("sys");
  });
  it("decodes against the plan schema minus item counts, but shows the model the full schema", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: "{}" });
    const p = geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent } } });
    await p.generateJson({ system: "sys", prompt: "hi", schema: PLAN_SCHEMA });
    const { config } = generateContent.mock.calls[0]![0];
    const sent = JSON.stringify(config.responseJsonSchema);
    expect(sent).not.toMatch(/"(\$id|minItems|maxItems|minProperties|maxProperties)"/);
    // everything else is kept: string lengths, patterns, number ranges, the step union
    expect(sent).toContain('"maxLength":4000');
    expect(sent).toContain('"pattern"');
    expect(sent).toContain(`"maximum":${CAPS.maxRps}`);
    expect(sent).toContain('"anyOf"');
    expect(config.systemInstruction).toContain('"maxItems":20');
    expect(PLAN_SCHEMA.properties.steps.maxItems).toBe(20); // the shared schema isn't mutated
  });
  it("servingSchema keeps a property that is named like a dropped keyword", () => {
    const s = { type: "object", maxProperties: 3, properties: { maxItems: { type: "integer" } }, items: [{ minItems: 1, type: "array" }] };
    expect(servingSchema(s)).toEqual({ type: "object", properties: { maxItems: { type: "integer" } }, items: [{ type: "array" }] });
  });
  it("sends maxOutputTokens for text", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: "hello" });
    const p = geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent } } });
    expect(await p.generateText({ system: "s", prompt: "p", maxOutputTokens: 50 })).toBe("hello");
    expect(generateContent.mock.calls[0]![0].config.maxOutputTokens).toBe(50);
  });
  it("wraps failures, empty, blocked and malformed replies as LlmError", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const mk = (impl: () => Promise<any>) =>
      geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent: impl } } });
    const bad = [
      mk(async () => { throw new Error("boom secret"); }),
      mk(async () => ({ text: "" })),
      mk(async () => ({ text: undefined, promptFeedback: { blockReason: "SAFETY" } })),
      mk(async () => ({ text: "not json" })),
    ];
    for (const p of bad) {
      const err = await p.generateJson({ system: "s", prompt: "p", schema }).catch((e: unknown) => e as Error) as Error;
      expect(err).toBeInstanceOf(LlmError);
      expect(err.name).toBe("LlmError");
      expect(err.message).not.toContain("secret");
    }
  });
  it("gives up with LlmError when the provider never answers, and aborts the request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let signal: AbortSignal | undefined;
    const generateContent = vi.fn((params: any) => {
      signal = params.config.abortSignal;
      return new Promise<never>(() => {}); // never settles, even when aborted
    });
    const p = geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent } }, timeoutMs: 20 });
    const err = (await p.generateText({ system: "s", prompt: "p" }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(LlmError);
    expect(err.message).toMatch(/didn't answer within/);
    expect(signal?.aborted).toBe(true);
  });
  it("marks text cut off at the output limit, and leaves finished text alone", async () => {
    const mk = (res: object) => geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent: async () => res } } });
    const cut = await mk({ text: "## Errors\nPOST /x had 3 ", candidates: [{ finishReason: "MAX_TOKENS" }] }).generateText({ system: "s", prompt: "p" });
    expect(cut).toBe(`## Errors\nPOST /x had 3\n\n${TRUNCATED_NOTE}`);
    const done = await mk({ text: "All good.", candidates: [{ finishReason: "STOP" }] }).generateText({ system: "s", prompt: "p" });
    expect(done).toBe("All good.");
  });
  it("explains empty or broken replies that hit the output limit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const mk = (res: object) => geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent: async () => res } } });
    await expect(mk({ text: "", candidates: [{ finishReason: "MAX_TOKENS" }] }).generateText({ system: "s", prompt: "p" }))
      .rejects.toMatchObject({ name: "LlmError", message: "The AI used its whole output limit before answering" });
    await expect(mk({ text: '{"a":', candidates: [{ finishReason: "MAX_TOKENS" }] }).generateJson({ system: "s", prompt: "p", schema: {} }))
      .rejects.toMatchObject({ name: "LlmError", message: "The AI's JSON reply was cut off at its output limit" });
  });
  it("clears the timer when the provider answers in time", async () => {
    vi.useFakeTimers();
    try {
      const generateContent = vi.fn().mockResolvedValue({ text: "fine" });
      const p = geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent } }, timeoutMs: 1000 });
      expect(await p.generateText({ system: "s", prompt: "p" })).toBe("fine");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says which quota ran out, or that Google is overloaded, instead of a generic failure", async () => {
    const fail = async (err: unknown) => {
      const generateContent = vi.fn().mockRejectedValue(err);
      const p = geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent } } });
      return p.generateText({ system: "s", prompt: "p" }).then(() => "resolved", (e: Error) => e.message);
    };
    const quota = (id: string) =>
      Object.assign(new Error(`{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"violations":[{"quotaId":"${id}"}]}]}}`), { status: 429 });
    expect(await fail(quota("GenerateRequestsPerDayPerProjectPerModel-FreeTier"))).toBe("The AI's free daily quota is used up (it resets at midnight Pacific time)");
    expect(await fail(quota("GenerateRequestsPerMinutePerProjectPerModel-FreeTier"))).toBe("The AI's per-minute limit was reached; try again in a minute");
    expect(await fail(Object.assign(new Error("429 Too Many Requests"), { status: 429 }))).toBe("The AI provider's quota is used up; try again later");
    expect(await fail(Object.assign(new Error('{"error":{"code":503,"message":"The model is overloaded."}}'), { status: 503 }))).toBe("The AI provider is overloaded right now; try again in a few minutes");
    expect(await fail(Object.assign(new Error("bad request"), { status: 400 }))).toBe("The AI provider request failed");
  });
});

describe.skipIf(!process.env.GEMINI_API_KEY)("live gemini", () => {
  it("round-trips a tiny JSON request", async () => {
    const p = providerFromEnv();
    const out = (await p.generateJson({
      system: "Answer with JSON only.",
      prompt: "Return ok=true.",
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    })) as { ok: boolean };
    expect(out.ok).toBe(true);
  }, 30_000);
});
