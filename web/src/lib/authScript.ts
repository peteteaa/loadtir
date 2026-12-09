import type { PlanAuth } from "@lt/shared/plan";

function q(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * Builds the curl command for a plan's token request. Deterministic: the AI never writes shell.
 * Returns null unless the URL stays on the target's own origin over http(s).
 */
export function tokenCurl(baseUrl: string, req: NonNullable<PlanAuth["tokenRequest"]>): string | null {
  const url = baseUrl.replace(/\/+$/, "") + req.path;
  let u: URL;
  let b: URL;
  try {
    u = new URL(url);
    b = new URL(baseUrl);
  } catch {
    return null;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.origin !== b.origin) return null;
  if (req.method === "POST") {
    const lines = [`curl -sS -X POST ${q(url)}`];
    if (req.body) {
      lines.push(`  -H 'Content-Type: application/json'`, `  -d ${q(JSON.stringify(req.body))}`);
    }
    return lines.join(" \\\n");
  }
  return `curl -sS ${q(url)}`;
}
