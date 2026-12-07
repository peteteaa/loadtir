export type DocMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface DocEndpoint {
  method: DocMethod;
  path: string;
  summary: string | null;
  parameters: Array<{ name: string; in: "path" | "query" | "header"; required: boolean; type: string | null; example: unknown }>;
  requestBody: { contentType: string; json: boolean; example: unknown } | null;
  /** Credential requirements (alternatives); null when none are needed. */
  auth: string[] | null;
  /** Where the endpoint came from; absent means a spec. */
  source?: "spec" | "ai-search" | "ai-docs";
  /** ai-search/ai-docs only: true when a read-only request got a non-404 answer, null when unchecked. */
  verified?: boolean | null;
}

export interface DocTool {
  name: string;
  description: string | null;
  inputSchema: unknown;
}

/** Stored at s3Keys.discovery(testId); read by the planner. */
export interface DiscoveryDoc {
  version: 1;
  kind: "rest" | "mcp";
  title: string | null;
  fetchedAt: string;
  truncated: boolean;
  endpoints?: DocEndpoint[];
  /** URL the spec came from; null when no spec was found (REST only). */
  specUrl?: string | null;
  tools?: DocTool[];
  /** How discovery adjusted endpoint paths to the target base URL; null when unchanged. */
  pathNote?: string | null;
  /** Summary of the fallback discovery (site, APIs.guru, AI), or what was tried when nothing was found. */
  searchNote?: string | null;
  /** How discovery found this doc. */
  discoverySource?: "spec-url" | "spec-probe" | "site-link" | "apis-guru" | "ai-docs" | "ai-search" | "none";
  searchSources?: Array<{ title: string | null; url: string }>;
}

export const DISCOVERY_LIMITS = {
  maxEndpoints: 200,
  maxTools: 200,
  summaryChars: 200,
  descriptionChars: 500,
  inputSchemaBytes: 4096,
  mcpPages: 5,
} as const;
