import { createHttpApi } from "./http";
import { getConfig } from "../config";
import type { Api } from "./types";

let impl: Promise<Api> | null = null;

/** The mock (and its validators) is only fetched when VITE_API is "mock" (no config.json). */
function load(): Promise<Api> {
  impl ??= (() => {
    const c = getConfig();
    if (c.apiMode === "mock") return import("./mock").then((m) => m.createMockApi());
    return Promise.resolve(createHttpApi(c.apiUrl));
  })();
  return impl;
}

const methods = [
  "listTargets", "createTarget", "getTarget", "deleteTarget", "deleteTest", "listTests", "createTest",
  "getTest", "updatePlan", "createRun", "getRun", "getRunResults",
] as const satisfies readonly (keyof Api)[];

export const api: Api = Object.fromEntries(
  methods.map((m) => [m, (...args: unknown[]) => load().then((a) => (a[m] as (...a: unknown[]) => Promise<unknown>)(...args))]),
) as unknown as Api;

export { ApiRequestError, toErrorInfo } from "./errors";
export type { Api } from "./types";
