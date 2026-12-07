/**
 * LLM provider seam. Lambdas depend on `LlmProvider`, never on a vendor SDK, so tests inject
 * fakes and a second provider can be added later. Error names (`LlmError`, `LlmNotConfigured`)
 * are what Step Functions Retry/Catch match on (Lambda errorType = error.name).
 */
import { GoogleGenAI } from "@google/genai";

/** Fast "flash" model; first named in the installed @google/genai README (v3.7.0) examples. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

export interface LlmProvider {
  generateJson(req: { system: string; prompt: string; schema: object }): Promise<unknown>;
  generateText(req: { system: string; prompt: string; maxOutputTokens?: number }): Promise<string>;
  /** Answer with Google Search grounding; `sources` are the web pages the answer was grounded on (max 10). */
  generateGrounded(req: { system: string; prompt: string; maxOutputTokens?: number }): Promise<{ text: string; sources: Array<{ title: string | null; url: string }> }>;
}

/** Transient provider failure (network, quota, blocked/empty response). Step Functions retries it. */
export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmError";
  }
}

export class LlmNotConfigured extends Error {
  constructor(message = "No Gemini API key is configured") {
    super(message);
    this.name = "LlmNotConfigured";
  }
}

/** The slice of GoogleGenAI we use; lets tests inject a fake. */
export interface GenAiClientLike {
  models: {
    generateContent(params: any): Promise<{
      text?: string;
      promptFeedback?: { blockReason?: string };
      candidates?: Array<{
        finishReason?: string;
        groundingMetadata?: { webSearchQueries?: string[]; groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> };
      }>;
      usageMetadata?: { thoughtsTokenCount?: number; candidatesTokenCount?: number };
    }>;
  };
}

/**
 * Per-call limit. Without one, a request Gemini never answers runs until the Lambda is killed
 * (lt-ai: 120 s) with no error to catch. Two planner attempts must fit inside those 120 s.
 */
export const GEMINI_TIMEOUT_MS = 50_000;

/** Appended by generateText when Gemini stopped at maxOutputTokens. */
export const TRUNCATED_NOTE = "_(Cut off: the AI reached its output limit.)_";

function isQuotaError(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  const msg = e instanceof Error ? e.message : String(e);
  return status === 429 || status === "RESOURCE_EXHAUSTED" || /\b429\b|RESOURCE_EXHAUSTED/.test(msg);
}

/** Keywords Gemini's constrained decoding can't serve at our sizes; ajv enforces them afterwards. */
const UNSERVABLE_KEYWORDS = new Set(["$id", "minItems", "maxItems", "minProperties", "maxProperties"]);

/**
 * The schema Gemini decodes against. Item-count bounds (steps ≤ 20, stages ≤ 10, headers ≤ 20, …)
 * blow up its state machine: the full plan schema gets 400 "The specified schema produces a
 * constraint that has too many states for serving". The full schema still goes in the prompt,
 * and callers validate the reply with ajv, so nothing gets looser.
 */
export function servingSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(servingSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (UNSERVABLE_KEYWORDS.has(k)) continue;
    // `properties` maps names to schemas: a property may be *called* maxItems, so keep every name.
    out[k] = k === "properties" && v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).map(([name, s]) => [name, servingSchema(s)]))
      : servingSchema(v);
  }
  return out;
}

export function geminiProvider(opts:{ apiKey: string; model: string; client?: GenAiClientLike; timeoutMs?: number }): LlmProvider {
  const client: GenAiClientLike = opts.client ?? (new GoogleGenAI({ apiKey: opts.apiKey }) as unknown as GenAiClientLike);
  const timeoutMs = opts.timeoutMs ?? GEMINI_TIMEOUT_MS;

  /** `finish` is Gemini's finishReason: "STOP" when done, "MAX_TOKENS" when cut off at the output limit. */
  async function call(config: Record<string, unknown>, system: string, prompt: string): Promise<{ text: string; finish: string | null; sources: Array<{ title: string | null; url: string }> }> {
    const started = Date.now();
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The race makes the limit hold even if a client ignores the abort signal.
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new LlmError(`The AI provider didn't answer within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
    });
    let res;
    try {
      res = await Promise.race([
        client.models.generateContent({
          model: opts.model,
          contents: prompt,
          config: { systemInstruction: system, ...config, abortSignal: ctl.signal },
        }),
        timedOut,
      ]);
    } catch (e) {
      const ms = Date.now() - started;
      if (e instanceof LlmError) {
        console.error(`gemini timed out: model=${opts.model} ms=${ms}`);
        throw e;
      }
      console.error(`gemini request failed: model=${opts.model} ms=${ms}`, e);
      if (config.tools && isQuotaError(e)) throw new LlmError("The AI provider's quota for Google Search is used up");
      throw new LlmError("The AI provider request failed");
    } finally {
      clearTimeout(timer);
    }
    const finish = res.candidates?.[0]?.finishReason ?? null;
    const u = res.usageMetadata;
    const gm = res.candidates?.[0]?.groundingMetadata;
    const sources: Array<{ title: string | null; url: string }> = [];
    for (const c of gm?.groundingChunks ?? []) {
      if (c.web?.uri && sources.length < 10) sources.push({ title: c.web.title ?? null, url: c.web.uri });
    }
    // Thinking tokens count against maxOutputTokens, so log both: a MAX_TOKENS finish with most of
    // the budget spent thinking means the limit is too low, not that the answer was long.
    console.log(
      `gemini answered: model=${opts.model} ms=${Date.now() - started} finish=${finish ?? "?"} ` +
        `thinking_tokens=${u?.thoughtsTokenCount ?? 0} answer_tokens=${u?.candidatesTokenCount ?? 0} chars=${res.text?.length ?? 0}` +
        (config.tools ? ` search_queries=${gm?.webSearchQueries?.length ?? 0} sources=${sources.length}` : ""),
    );
    const block = res.promptFeedback?.blockReason;
    if (block) throw new LlmError(`The AI provider blocked the request (${block})`);
    const text = res.text;
    if (!text || !text.trim()) {
      throw new LlmError(finish === "MAX_TOKENS" ? "The AI used its whole output limit before answering" : "The AI provider returned an empty response");
    }
    return { text, finish, sources };
  }

  return {
    async generateJson({ system, prompt, schema }) {
      // The full JSON Schema goes in responseJsonSchema (anyOf / additionalProperties are not in
      // the OpenAPI-subset responseSchema). The schema text is repeated in the system prompt in
      // case the provider ignores part of it; callers validate with ajv regardless. The decoding
      // schema drops the item-count bounds Gemini can't serve (see servingSchema); the prompt keeps them.
      const sys = `${system}\n\nReply with a single JSON document that validates against this JSON Schema:\n${JSON.stringify(schema)}`;
      const { text, finish } = await call({ responseMimeType: "application/json", responseJsonSchema: servingSchema(schema) }, sys, prompt);
      try {
        return JSON.parse(text);
      } catch {
        throw new LlmError(finish === "MAX_TOKENS" ? "The AI's JSON reply was cut off at its output limit" : "The AI provider returned malformed JSON");
      }
    },
    async generateGrounded({ system, prompt, maxOutputTokens }) {
      const { text, sources } = await call({ tools: [{ googleSearch: {} }], maxOutputTokens: maxOutputTokens ?? 8192 }, system, prompt);
      return { text, sources };
    },
    async generateText({ system, prompt, maxOutputTokens }) {
      const { text, finish } = await call(maxOutputTokens ? { maxOutputTokens } : {}, system, prompt);
      // Say so rather than end mid-sentence with no explanation.
      return finish === "MAX_TOKENS" ? `${text.trimEnd()}\n\n${TRUNCATED_NOTE}` : text;
    },
  };
}

export function providerFromEnv(env: Record<string, string | undefined> = process.env): LlmProvider {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new LlmNotConfigured();
  return geminiProvider({ apiKey, model: env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL });
}
