import { createHttpApi } from "./http";
import type { Api } from "./types";

let impl: Promise<Api> | null = null;

/** The mock (and its validators) is only fetched when VITE_API is "mock" or unset. */
function load(): Promise<Api> {
  impl ??= (() => {
    const mode = import.meta.env.VITE_API;
    if (!mode || mode === "mock") return import("./mock").then((m) => m.createMockApi());
    return Promise.resolve(createHttpApi(import.meta.env.VITE_API_URL ?? ""));
  })();
  return impl;
}

const methods = [
  "listTargets", "createTarget", "getTarget", "deleteTarget", "listTests", "createTest",
  "getTest", "updatePlan", "createRun", "getRun", "getRunResults",
] as const satisfies readonly (keyof Api)[];

export const api: Api = Object.fromEntries(
  methods.map((m) => [m, (...args: unknown[]) => load().then((a) => (a[m] as (...a: unknown[]) => Promise<unknown>)(...args))]),
) as unknown as Api;

export { ApiRequestError, toErrorInfo } from "./errors";
export type { Api } from "./types";
