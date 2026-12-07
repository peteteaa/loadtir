/**
 * Run discovery locally and print what the planner would see. Same code and the same
 * private-address block as lt-ai; no AWS. A target with no spec also gets the site and APIs.guru lookups; with GEMINI_API_KEY set it also gets AI docs reading and the web-search fallback.
 *
 *   npx tsx services/ai/discover-cli.ts <baseUrl> [specUrl]        # REST (spec optional)
 *   npx tsx services/ai/discover-cli.ts --mcp <mcpUrl>             # MCP server
 *   add --json to print the whole discovery document
 */
import { safeFetch } from "../lib/safe-fetch";
import { providerFromEnv } from "@lt/shared/llm";
import { buildRestDoc, fallbackDiscovery } from "./discovery";
import { DISCOVERY_BUDGET_MS } from "./ai-endpoints";
import { discoverMcp } from "./mcp";

const args = process.argv.slice(2);
const json = args.includes("--json");
const mcp = args.includes("--mcp");
const [url, specUrl] = args.filter((a) => !a.startsWith("--"));
if (!url) {
  console.error("usage: discover-cli.ts <baseUrl> [specUrl] | --mcp <mcpUrl>   [--json]");
  process.exit(2);
}

const fetch = (u: string, o?: Parameters<typeof safeFetch>[1]) => safeFetch(u, o);

try {
  if (mcp) {
    const m = await discoverMcp(url, fetch);
    if (json) console.log(JSON.stringify(m, null, 2));
    else {
      console.log(`MCP server: ${m.title ?? "(no name)"} — ${m.tools.length} tool(s)${m.truncated ? " (truncated)" : ""}`);
      for (const t of m.tools) console.log(`  ${t.name}${t.description ? ` — ${t.description.slice(0, 80)}` : ""}`);
    }
  } else {
    const deps = { fetch, now: () => new Date(), provider: process.env.GEMINI_API_KEY?.trim() ? () => providerFromEnv() : undefined };
    let doc = await buildRestDoc(specUrl ?? null, url, deps);
    if (!specUrl && doc.specUrl === null && (doc.endpoints ?? []).length === 0) doc = await fallbackDiscovery(url, doc, deps, Date.now() + DISCOVERY_BUDGET_MS);
    if (json) console.log(JSON.stringify(doc, null, 2));
    else {
      const eps = doc.endpoints ?? [];
      console.log(`Discovery source: ${doc.discoverySource ?? "unknown"}`);
      console.log(`Spec: ${doc.specUrl ?? "none found (the planner will use only requests named in the goal)"}`);
      if (doc.title) console.log(`Title: ${doc.title}`);
      if (doc.pathNote) console.log(`Path note: ${doc.pathNote}`);
      if (doc.searchNote) console.log(`Discovery note: ${doc.searchNote}`);
      for (const src of doc.searchSources ?? []) console.log(`  source: ${src.title ?? "(untitled)"} ${src.url}`);
      console.log(`${eps.length} endpoint(s)${doc.truncated ? " (truncated)" : ""}:`);
      for (const e of eps) {
        const flags = [
          e.source === "ai-search" || e.source === "ai-docs" ? `verified: ${e.verified === null || e.verified === undefined ? "no (unchecked)" : e.verified}` : null,
          e.auth ? `auth: ${e.auth.join(" OR ")}` : null,
          e.requestBody ? `body: ${e.requestBody.contentType}${e.requestBody.json ? "" : " (NOT JSON: can't be load-tested)"}` : null,
          e.parameters.some((p) => p.in === "header") ? `headers: ${e.parameters.filter((p) => p.in === "header").map((p) => p.name).join(", ")}` : null,
        ].filter(Boolean);
        console.log(`  ${e.method.padEnd(6)} ${url.replace(/\/+$/, "")}${e.path}${flags.length ? `\n         ${flags.join(" | ")}` : ""}`);
      }
    }
  }
} catch (e) {
  console.error(`discovery failed: ${(e as Error).message}`);
  process.exit(1);
}
