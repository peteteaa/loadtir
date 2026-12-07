import { describe, expect, it, vi } from "vitest";
import { DEFAULT_GEMINI_MODEL, LlmError, LlmNotConfigured, TRUNCATED_NOTE, geminiProvider, providerFromEnv, servingSchema } from "./llm";
import { PLAN_SCHEMA } from "./plan";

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
    expect(DEFAULT_GEMINI_MODEL).toMatch(/flash/);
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
    expect(sent).toContain('"maximum":500');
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

  it("generateGrounded sends googleSearch and parses sources", async () => {
    const generateContent = vi.fn().mockResolvedValue({
      text: "{}",
      candidates: [{ finishReason: "STOP", groundingMetadata: { webSearchQueries: ["q"], groundingChunks: [{ web: { uri: "https://a.dev/x", title: "A" } }, { web: { uri: "https://b.dev" } }, {}] } }],
    });
    const p = geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent } } });
    const out = await p.generateGrounded({ system: "s", prompt: "p" });
    expect(out).toEqual({ text: "{}", sources: [{ title: "A", url: "https://a.dev/x" }, { title: null, url: "https://b.dev" }] });
    const cfg = generateContent.mock.calls[0]![0].config;
    expect(cfg.tools).toEqual([{ googleSearch: {} }]);
    expect(cfg.maxOutputTokens).toBe(8192);
  });
  it("generateGrounded caps sources at 10", async () => {
    const chunks = Array.from({ length: 15 }, (_, i) => ({ web: { uri: `https://s${i}.dev` } }));
    const generateContent = vi.fn().mockResolvedValue({ text: "x", candidates: [{ groundingMetadata: { groundingChunks: chunks } }] });
    const p = geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent } } });
    expect((await p.generateGrounded({ system: "s", prompt: "p" })).sources).toHaveLength(10);
  });
  it("generateGrounded maps 429 to a quota LlmError", async () => {
    const generateContent = vi.fn().mockRejectedValue(Object.assign(new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}'), { status: 429 }));
    const p = geminiProvider({ apiKey: "k", model: "m", client: { models: { generateContent } } });
    const err = (await p.generateGrounded({ system: "s", prompt: "p" }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(LlmError);
    expect(err.message).toBe("The AI provider's quota for Google Search is used up");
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
