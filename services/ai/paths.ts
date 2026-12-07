/** Align spec endpoint paths with the target's base URL path. Pure. */
import type { DocEndpoint } from "./discovery-doc";

const stripTrailing = (p: string) => p.replace(/\/+$/, "");

export function alignEndpointPaths(
  endpoints: DocEndpoint[],
  serverPath: string,
  targetBaseUrl: string,
): { endpoints: DocEndpoint[]; note: string | null } {
  let B = "";
  try {
    B = stripTrailing(new URL(targetBaseUrl).pathname);
  } catch {
    /* keep "" */
  }
  const P = serverPath;
  let out = endpoints;
  const notes: string[] = [];

  if (P !== "" && !(B === P || B.endsWith(P))) {
    if (B === "" || P.startsWith(B + "/")) {
      const prefix = P.slice(B.length);
      out = out.map((e) => ({ ...e, path: e.path === "/" ? prefix : prefix + e.path }));
      notes.push(`Added ${prefix} from the spec's servers to every path.`);
    } else {
      notes.push(`The spec's server path ${P} doesn't match the target's base path ${B}; paths were left as the spec lists them.`);
    }
  }

  if (B !== "" && out.length > 0 && out.every((e) => e.path === B || e.path.startsWith(B + "/"))) {
    out = out.map((e) => ({ ...e, path: e.path === B ? "/" : e.path.slice(B.length) }));
    notes.push(`Removed ${B} (already in the target's base URL) from every path.`);
  }

  return { endpoints: out, note: notes.length ? notes.join(" ") : null };
}
