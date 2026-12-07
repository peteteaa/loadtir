/** Minimal MCP streamable-HTTP client for discovery: initialize, tools/list, session cleanup. */
import { DISCOVERY_LIMITS, type DocTool } from "./discovery-doc";
import { discoveryFailed } from "./errors";
import type { SafeFetchOptions, SafeFetchResponse } from "../lib/safe-fetch";

export type FetchFn = (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;

const PROTOCOL_VERSION = "2025-06-18";

/** Pull the JSON-RPC message with `id` out of a JSON or SSE body. */
export function parseRpcBody(body: string, contentType: string, id: number): any | null {
  const text = body.trim();
  if (!text) return null;
  const candidates: unknown[] = [];
  if (contentType.includes("text/event-stream") || text.startsWith("event:") || text.startsWith("data:") || text.startsWith(":")) {
    for (const ev of text.split(/\r?\n\r?\n/)) {
      const data = ev
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue;
      try {
        candidates.push(JSON.parse(data));
      } catch {
        /* skip */
      }
    }
  } else {
    try {
      const j = JSON.parse(text);
      candidates.push(...(Array.isArray(j) ? j : [j]));
    } catch {
      return null;
    }
  }
  return (candidates.find((c) => (c as any)?.id === id) as any) ?? null;
}

export async function discoverMcp(
  endpoint: string,
  fetch: FetchFn,
): Promise<{ tools: DocTool[]; truncated: boolean; title: string | null }> {
  const baseHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  let nextId = 1;
  let sessionHeaders: Record<string, string> = {};

  async function rpc(method: string, params: unknown, what: string, headers: Record<string, string>): Promise<any> {
    const id = nextId++;
    let res: SafeFetchResponse;
    try {
      res = await fetch(endpoint, { method: "POST", headers: { ...baseHeaders, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    } catch (e) {
      console.error("mcp request failed", method, e);
      throw discoveryFailed(`The MCP server didn't answer ${what}`);
    }
    if (res.status < 200 || res.status >= 300) throw discoveryFailed(`The MCP server rejected ${what} (HTTP ${res.status})`);
    const msg = parseRpcBody(res.body, res.headers["content-type"] ?? "", id);
    if (!msg) throw discoveryFailed(`The MCP server didn't answer ${what}`);
    if (msg.error) {
      const m = typeof msg.error.message === "string" ? msg.error.message.slice(0, 100) : "error";
      throw discoveryFailed(`The MCP server returned an error for ${what}: ${m}`);
    }
    return { result: msg.result ?? {}, res };
  }

  const init = await rpc(
    "initialize",
    { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "loadtester-discovery", version: "1.0" } },
    "initialize",
    {},
  );
  const sessionId = init.res.headers["mcp-session-id"] as string | undefined;
  const negotiated = typeof init.result.protocolVersion === "string" ? init.result.protocolVersion : PROTOCOL_VERSION;
  sessionHeaders = { "MCP-Protocol-Version": negotiated, ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) };
  const title = typeof init.result.serverInfo?.name === "string" ? init.result.serverInfo.name.slice(0, 200) : null;

  try {
    try {
      await fetch(endpoint, {
        method: "POST",
        headers: { ...baseHeaders, ...sessionHeaders },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
    } catch (e) {
      console.error("mcp initialized notification failed", e);
    }

    const tools: DocTool[] = [];
    let truncated = false;
    let cursor: string | undefined;
    for (let page = 0; page < DISCOVERY_LIMITS.mcpPages; page++) {
      const { result } = await rpc("tools/list", cursor ? { cursor } : {}, "tools/list", sessionHeaders);
      for (const t of Array.isArray(result.tools) ? result.tools : []) {
        if (!t || typeof t.name !== "string" || !t.name) continue;
        if (tools.length >= DISCOVERY_LIMITS.maxTools) {
          truncated = true;
          break;
        }
        let inputSchema: unknown = t.inputSchema ?? { type: "object" };
        if (JSON.stringify(inputSchema).length > DISCOVERY_LIMITS.inputSchemaBytes) {
          inputSchema = { type: "object" };
          truncated = true;
        }
        const d = typeof t.description === "string" ? t.description : null;
        tools.push({ name: t.name.slice(0, 128), description: d === null ? null : d.slice(0, DISCOVERY_LIMITS.descriptionChars), inputSchema });
      }
      cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor || truncated) break;
    }
    if (cursor) truncated = true;
    return { tools, truncated, title };
  } finally {
    if (sessionId) {
      try {
        await fetch(endpoint, { method: "DELETE", headers: sessionHeaders });
      } catch {
        /* best effort */
      }
    }
  }
}
