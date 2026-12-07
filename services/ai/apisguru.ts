/**
 * Look the target up in the public APIs.guru spec directory. Only https://api.apis.guru URLs are fetched.
 * Never throws: any problem becomes `{ doc: null, note }`.
 */
import type { DiscoveryDoc } from "./discovery-doc";
import type { DiscoveryDeps } from "./discovery";
import { fetchSpecUrl } from "./discovery";
import { isObj } from "./ai-endpoints";

const HOST = "https://api.apis.guru";
const PROVIDERS_URL = `${HOST}/v2/providers.json`;
/** Big public APIs have big specs (GitHub's is ~11.6 MB); endpoints are capped at 200 anyway. */
export const SPEC_MAX_BYTES = 20_000_000;

export interface ApisGuruDeps {
  fetch: DiscoveryDeps["fetch"];
  now: () => Date;
}

/** Full hostname, then each parent down to the last two labels. */
export function providerCandidates(hostname: string): string[] {
  const labels = hostname.toLowerCase().split(".");
  const out: string[] = [];
  for (let i = 0; i <= Math.max(0, labels.length - 2); i++) out.push(labels.slice(i).join("."));
  return out;
}

async function getJson(url: string, deps: ApisGuruDeps): Promise<unknown> {
  const res = await deps.fetch(url, { timeoutMs: 10_000, maxBytes: 1_000_000 });
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(res.body);
}

function hostOf(u: unknown): string | null {
  if (typeof u !== "string") return null;
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return null;
  }
}

type Api = Record<string, unknown>;

function pickApi(apis: Record<string, Api>, provider: string, hostname: string): string | null {
  const keys = Object.keys(apis);
  if (apis[`${provider}:${hostname}`]) return `${provider}:${hostname}`;
  const byOrigin = keys.find((k) => {
    const info = apis[k]!.info;
    const origins = isObj(info) && Array.isArray(info["x-origin"]) ? info["x-origin"] : [];
    return origins.some((o) => isObj(o) && hostOf(o.url) === hostname);
  });
  if (byOrigin) return byOrigin;
  // Only the provider's default entry, and only when the target IS that host. Looser guesses
  // ("the only API listed", a similar service name) matched the wrong API in practice:
  // petstore3.swagger.io picked swagger.io:generator, whose origin is generator.swagger.io.
  if (provider === hostname && apis[provider]) return provider;
  return null;
}

export async function apisGuruDiscover(baseUrl: string, deps: ApisGuruDeps): Promise<{ doc: DiscoveryDoc | null; note: string }> {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    let providers: unknown;
    try {
      providers = await getJson(PROVIDERS_URL, deps);
    } catch (e) {
      return { doc: null, note: `APIs.guru directory unavailable (${e instanceof Error ? e.message.slice(0, 100) : "request failed"})` };
    }
    const data = isObj(providers) && Array.isArray(providers.data) ? (providers.data as unknown[]) : [];
    const provider = providerCandidates(hostname).find((c) => data.includes(c));
    if (!provider) return { doc: null, note: "not in the APIs.guru directory" };

    let listing: unknown;
    try {
      listing = await getJson(`${HOST}/v2/${encodeURIComponent(provider)}.json`, deps);
    } catch (e) {
      return { doc: null, note: `APIs.guru listing for ${provider} unavailable (${e instanceof Error ? e.message.slice(0, 100) : "request failed"})` };
    }
    const apis = isObj(listing) && isObj(listing.apis) ? (listing.apis as Record<string, Api>) : {};
    for (const k of Object.keys(apis)) if (!isObj(apis[k])) delete apis[k];
    const n = Object.keys(apis).length;
    const key = pickApi(apis, provider, hostname);
    if (!key) return { doc: null, note: `APIs.guru lists ${n} APIs for ${provider}, none clearly for ${hostname}` };

    const swaggerUrl = apis[key]!.swaggerUrl;
    if (typeof swaggerUrl !== "string" || !swaggerUrl.startsWith(`${HOST}/`)) return { doc: null, note: `APIs.guru entry ${key} has no usable spec URL` };
    try {
      const doc = await fetchSpecUrl(swaggerUrl, baseUrl, {
        now: deps.now,
        fetch: (u, o) => (u.startsWith(`${HOST}/`) ? deps.fetch(u, { ...o, timeoutMs: 20_000, maxBytes: SPEC_MAX_BYTES }) : Promise.reject(new Error("blocked: not api.apis.guru"))),
      });
      const note = `Spec from the APIs.guru directory (${key}).`;
      return { doc: { ...doc, discoverySource: "apis-guru", searchNote: note }, note };
    } catch (e) {
      return { doc: null, note: `APIs.guru spec for ${key} unusable (${e instanceof Error ? e.message.slice(0, 100) : "error"})` };
    }
  } catch (e) {
    return { doc: null, note: `APIs.guru lookup failed (${e instanceof Error ? e.message.slice(0, 100) : "unexpected error"})` };
  }
}
