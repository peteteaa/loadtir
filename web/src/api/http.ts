import type { ApiError } from "@lt/shared/api";
import { auth, SESSION_EXPIRED } from "../auth";
import { ApiRequestError } from "./errors";
import type { Api } from "./types";

export function createHttpApi(baseUrl: string): Api {
  const root = baseUrl.replace(/\/+$/, "");

  async function send(method: string, path: string, token: string, body?: unknown): Promise<Response> {
    // API Gateway's Cognito authorizer (REST) expects the bare ID token, no "Bearer " prefix.
    const headers: Record<string, string> = { Authorization: token };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    try {
      return await fetch(`${root}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiRequestError(0, { error: "Network error: could not reach the API" });
    }
  }

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res = await send(method, path, await auth.getIdToken(), body);
    if (res.status === 401) {
      // The token may have been revoked or expired early: refresh once and retry.
      res = await send(method, path, await auth.getIdToken({ forceRefresh: true }), body);
      if (res.status === 401) {
        auth.clearSession(); // RequireAuth then routes to /signin; no redirect loop
        throw new ApiRequestError(401, { error: SESSION_EXPIRED });
      }
    }
    if (!res.ok) {
      let parsed: ApiError = { error: `Request failed (${res.status})` };
      try {
        const j = (await res.json()) as Partial<ApiError>;
        if (typeof j.error === "string") parsed = { error: j.error, details: Array.isArray(j.details) ? j.details : undefined };
      } catch {
        /* non-JSON error body */
      }
      throw new ApiRequestError(res.status, parsed);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  return {
    listTargets: () => request("GET", "/targets"),
    createTarget: (b) => request("POST", "/targets", b),
    getTarget: (id) => request("GET", `/targets/${encodeURIComponent(id)}`),
    deleteTarget: (id) => request("DELETE", `/targets/${encodeURIComponent(id)}`),
    deleteTest: (id) => request("DELETE", `/tests/${encodeURIComponent(id)}`),
    listTests: () => request("GET", "/tests"),
    createTest: (b) => request("POST", "/tests", b),
    getTest: (id) => request("GET", `/tests/${encodeURIComponent(id)}`),
    updatePlan: (id, plan) => request("PUT", `/tests/${encodeURIComponent(id)}/plan`, { plan }),
    createRun: (id, body) => request("POST", `/tests/${encodeURIComponent(id)}/runs`, body),
    getRun: (id) => request("GET", `/runs/${encodeURIComponent(id)}`),
    getRunResults: (id) => request("GET", `/runs/${encodeURIComponent(id)}/results`),
  };
}
