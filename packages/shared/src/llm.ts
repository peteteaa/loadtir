/**
 * LLM provider seam. Lambdas depend on `LlmProvider`, never on a vendor SDK, so tests inject
 * fakes and a second provider can be added later. Error names (`LlmError`, `LlmNotConfigured`)
 * are what Step Functions Retry/Catch match on (Lambda errorType = error.name).
 */
import { GoogleGenAI } from "@google/genai";

/**
 * Tried in order: when one is out of quota, overloaded or unknown, the next gets the request.
 * Flash-Lite goes first because on the free tier it allows 500 requests a day and 15 a minute,
 * against 20 a day and 5 a minute for Flash, and it answers faster. GEMINI_MODEL overrides the
 * list (comma-separated).
 */
export const DEFAULT_GEMINI_MODELS: readonly string[] = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"];

/**
 * The planner puts Flash first: Flash-Lite answers in ~2 s but drops optional instructions, such as
 * adding `auth.tokenRequest` for an API's login route (seen on QuickPizza, 2026-12-07). Plans are one
 * or two calls per test, so Flash's 20 a day go a long way; after that, Lite takes over. Override
 * with GEMINI_PLANNER_MODEL, or GEMINI_MODEL for every step.
 */
export const DEFAULT_PLANNER_MODELS: readonly string[] = ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];

export type LlmPurpose = "default" | "planner";

/** No fallback model is started with less than this left of the call's time limit. */
const MIN_FALLBACK_MS = 5_000;

/**
 * Time held back for the next model while one is tried. An overloaded model often hangs instead of
 * answering 503 (gemini-3.8-flash, 2026-12-09), and without a reserve it used the whole limit, so the
 * fallback never ran. Healthy Flash plans take 5-43 s (median ~16 s), so Flash still gets 35 of 50 s.
 */
export const FALLBACK_RESERVE_MS = 15_000;

/** How long a model that hung, was overloaded, out of quota or unknown goes to the back of the list. */
export const MODEL_COOLDOWN_MS = 5 * 60_000;

/**
 * Model -> when it may lead again. Module-level, so a warm Lambda remembers between invocations:
 * Step Functions' retry and the next test don't wait out a model that just hung.
 */
const sharedCooldowns = new Map<string, number>();

export interface LlmProvider {
  generateJson(req: { system: string; prompt: string; schema: object }): Promise<unknown>;
  generateText(req: { system: string; prompt: string; maxOutputTokens?: number }): Promise<string>;
}

/** Transient provider failure (network, quota, blocked/empty response). Step Functions retries it. */
export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmError";
  }
}

/** A failure another model may not have: quota, overload, unknown model. Still named "LlmError". */
class ModelUnavailable extends LlmError {}

/** No answer within the model's share of the time limit. */
class TimedOut extends ModelUnavailable {}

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

function isOverloaded(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  const msg = e instanceof Error ? e.message : String(e);
  return status === 503 || status === "UNAVAILABLE" || /\b503\b|UNAVAILABLE|overloaded/i.test(msg);
}

function isNotFound(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  const msg = e instanceof Error ? e.message : String(e);
  return status === 404 || status === "NOT_FOUND" || /"code":\s*404|NOT_FOUND/.test(msg);
}

/**
 * Which quota ran out, read from the quotaId in Google's error details, e.g.
 * "GenerateRequestsPerDayPerProjectPerModel-FreeTier". The free plan allows only ~20 requests a day per model.
 */
export function quotaMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/PerDay/i.test(msg)) return "The AI's free daily quota is used up (it resets at midnight Pacific time)";
  if (/PerMinute/i.test(msg)) return "The AI's per-minute limit was reached; try again in a minute";
  return "The AI provider's quota is used up; try again later";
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

/**
 * `cooldowns`: models that just failed are tried last until the time stored for them. providerFromEnv
 * passes one map shared by the whole Lambda; without it, the list order is always used.
 */
export function geminiProvider(opts: {
  apiKey: string;
  model: string | readonly string[];
  client?: GenAiClientLike;
  timeoutMs?: number;
  cooldowns?: Map<string, number>;
}): LlmProvider {
  const client: GenAiClientLike = opts.client ?? (new GoogleGenAI({ apiKey: opts.apiKey }) as unknown as GenAiClientLike);
  const timeoutMs = opts.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const models = typeof opts.model === "string" ? [opts.model] : [...opts.model];
  if (models.length === 0) throw new Error("geminiProvider needs at least one model");
  const cooldowns = opts.cooldowns;

  /** The list order, with models still cooling down moved to the back (kept as a last resort). */
  function tryOrder(): string[] {
    if (!cooldowns) return models;
    const now = Date.now();
    const cooling = (m: string) => (cooldowns.get(m) ?? 0) > now;
    return [...models.filter((m) => !cooling(m)), ...models.filter(cooling)];
  }

  /**
   * One request, moving down the model list on quota, overload, unknown-model errors and hangs. All
   * attempts share one time limit, so a call still ends within `timeoutMs` (the planner's two
   * attempts must fit in lt-ai's 120 s). Each model but the last leaves FALLBACK_RESERVE_MS of it
   * for the next.
   */
  async function call(config: Record<string, unknown>, system: string, prompt: string): Promise<{ text: string; finish: string | null }> {
    const deadline = Date.now() + timeoutMs;
    const order = tryOrder();
    for (let i = 0; ; i++) {
      const model = order[i]!;
      const next = order[i + 1];
      const left = deadline - Date.now();
      const own = next && left - FALLBACK_RESERVE_MS >= MIN_FALLBACK_MS ? left - FALLBACK_RESERVE_MS : left;
      try {
        return await callModel(model, own, config, system, prompt);
      } catch (e) {
        if (e instanceof ModelUnavailable) cooldowns?.set(model, Date.now() + MODEL_COOLDOWN_MS);
        if (e instanceof ModelUnavailable && next && deadline - Date.now() >= MIN_FALLBACK_MS) {
          console.warn(`gemini falling back: ${model} -> ${next} (${e.message})`);
          continue;
        }
        // The user sees the whole call's limit, not the last model's share of it.
        throw e instanceof TimedOut ? new LlmError(`The AI provider didn't answer within ${Math.round(timeoutMs / 1000)} s`) : e;
      }
    }
  }

  /** `finish` is Gemini's finishReason: "STOP" when done, "MAX_TOKENS" when cut off at the output limit. */
  async function callModel(model: string, limitMs: number, config: Record<string, unknown>, system: string, prompt: string): Promise<{ text: string; finish: string | null }> {
    const started = Date.now();
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The race makes the limit hold even if a client ignores the abort signal.
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new TimedOut(`${model} didn't answer within ${Math.round(limitMs / 1000)} s`));
      }, limitMs);
    });
    let res;
    try {
      res = await Promise.race([
        client.models.generateContent({
          model,
          contents: prompt,
          config: { systemInstruction: system, ...config, abortSignal: ctl.signal },
        }),
        timedOut,
      ]);
    } catch (e) {
      const ms = Date.now() - started;
      if (e instanceof TimedOut) {
        console.error(`gemini timed out: model=${model} ms=${ms}`);
        throw e;
      }
      console.error(`gemini request failed: model=${model} ms=${ms}`, e);
      if (isQuotaError(e)) throw new ModelUnavailable(quotaMessage(e));
      if (isOverloaded(e)) throw new ModelUnavailable("The AI provider is overloaded right now; try again in a few minutes");
      if (isNotFound(e)) throw new ModelUnavailable(`The AI model "${model}" isn't available`);
      throw new LlmError("The AI provider request failed");
    } finally {
      clearTimeout(timer);
    }
    const finish = res.candidates?.[0]?.finishReason ?? null;
    const u = res.usageMetadata;
    // Thinking tokens count against maxOutputTokens, so log both: a MAX_TOKENS finish with most of
    // the budget spent thinking means the limit is too low, not that the answer was long.
    console.log(
      `gemini answered: model=${model} ms=${Date.now() - started} finish=${finish ?? "?"} ` +
        `thinking_tokens=${u?.thoughtsTokenCount ?? 0} answer_tokens=${u?.candidatesTokenCount ?? 0} chars=${res.text?.length ?? 0}`,
    );
    const block = res.promptFeedback?.blockReason;
    if (block) throw new LlmError(`The AI provider blocked the request (${block})`);
    const text = res.text;
    if (!text || !text.trim()) {
      throw new LlmError(finish === "MAX_TOKENS" ? "The AI used its whole output limit before answering" : "The AI provider returned an empty response");
    }
    return { text, finish };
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
    async generateText({ system, prompt, maxOutputTokens }) {
      const { text, finish } = await call(maxOutputTokens ? { maxOutputTokens } : {}, system, prompt);
      // Say so rather than end mid-sentence with no explanation.
      return finish === "MAX_TOKENS" ? `${text.trimEnd()}\n\n${TRUNCATED_NOTE}` : text;
    },
  };
}

export function providerFromEnv(env: Record<string, string | undefined> = process.env, purpose: LlmPurpose = "default"): LlmProvider {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new LlmNotConfigured();
  return geminiProvider({ apiKey, model: modelsFromEnv(env, purpose), cooldowns: sharedCooldowns });
}

/**
 * The models to try, in order, from comma-separated env lists. The planner reads GEMINI_PLANNER_MODEL,
 * then GEMINI_MODEL, then DEFAULT_PLANNER_MODELS; everything else reads GEMINI_MODEL, then
 * DEFAULT_GEMINI_MODELS. Blank values count as unset.
 */
export function modelsFromEnv(env: Record<string, string | undefined> = process.env, purpose: LlmPurpose = "default"): string[] {
  const list = (v: string | undefined) => (v ?? "").split(",").map((m) => m.trim()).filter(Boolean);
  const candidates = purpose === "planner" ? [list(env.GEMINI_PLANNER_MODEL), list(env.GEMINI_MODEL)] : [list(env.GEMINI_MODEL)];
  return candidates.find((c) => c.length > 0) ?? [...(purpose === "planner" ? DEFAULT_PLANNER_MODELS : DEFAULT_GEMINI_MODELS)];
}
