/**
 * SSRF-safe fetch for URLs the target owner controls (OpenAPI spec, MCP endpoint). Lambdas
 * that use it run outside the VPC, but they still must not reach metadata or private ranges.
 *
 * Defences: scheme allowlist, no credentials, a static host check (IP literals skip DNS), a
 * `lookup` that rejects when ANY resolved address is forbidden (so the address we connect to is
 * the one we checked), per-hop revalidation of GET redirects, an overall timeout, a byte cap.
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { isForbiddenHost } from "@lt/shared/api";

export interface SafeFetchOptions {
  method?: "GET" | "POST" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowPrivateNetworks?: boolean;
}

export interface SafeFetchResponse {
  status: number;
  /** Lowercased keys; repeated headers are joined with ", ". */
  headers: Record<string, string>;
  body: string;
  /** Final URL after redirects. */
  url: string;
}

export class SafeFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeFetchError";
  }
}

/** Static checks on one URL (one hop). Throws SafeFetchError. */
export function assertUrlAllowed(raw: string | URL, allowPrivateNetworks = false): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SafeFetchError("Invalid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new SafeFetchError("Only http and https URLs are allowed");
  if (u.username || u.password) throw new SafeFetchError("URLs with credentials aren't allowed");
  if (!allowPrivateNetworks && isForbiddenHost(u.hostname)) {
    throw new SafeFetchError("Private, local and metadata addresses aren't allowed");
  }
  return u;
}

function guardedLookup(allowPrivateNetworks: boolean): LookupFunction {
  return (hostname, options, callback) => {
    const opts = typeof options === "number" ? { family: options } : options;
    dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
      const cb = callback as (e: NodeJS.ErrnoException | null, a?: unknown, f?: number) => void;
      if (err) return cb(err);
      const list = addresses as dns.LookupAddress[];
      if (!allowPrivateNetworks && list.some((a) => isForbiddenHost(a.address))) {
        return cb(new SafeFetchError("Private, local and metadata addresses aren't allowed"));
      }
      if (opts.all) return cb(null, list);
      const first = list[0];
      if (!first) return cb(new SafeFetchError("Host did not resolve"));
      cb(null, first.address, first.family);
    });
  };
}

interface Deadline {
  at: number;
}

function once(
  u: URL,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  o: Required<Pick<SafeFetchOptions, "maxBytes" | "allowPrivateNetworks">>,
  deadline: Deadline,
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const remaining = deadline.at - Date.now();
    if (remaining <= 0) return reject(new SafeFetchError("Request timed out"));
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(
      u,
      { method, headers, lookup: guardedLookup(o.allowPrivateNetworks), agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > o.maxBytes) {
            req.destroy();
            return reject(new SafeFetchError(`Response is larger than ${o.maxBytes} bytes`));
          }
          chunks.push(c);
        });
        res.on("end", () => {
          clearTimeout(timer);
          const h: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
          resolve({ status: res.statusCode ?? 0, headers: h, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (e) => reject(e));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      reject(new SafeFetchError("Request timed out"));
    }, remaining);
    req.on("close", () => clearTimeout(timer));
    req.on("error", (e) => {
      clearTimeout(timer);
      reject(e instanceof SafeFetchError ? e : new SafeFetchError(`Request failed (${(e as NodeJS.ErrnoException).code ?? e.message})`));
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export async function safeFetch(url: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResponse> {
  const method = opts.method ?? "GET";
  const maxRedirects = opts.maxRedirects ?? 3;
  const allowPrivateNetworks = opts.allowPrivateNetworks ?? false;
  const maxBytes = opts.maxBytes ?? 5_000_000;
  const deadline = { at: Date.now() + (opts.timeoutMs ?? 10_000) };
  const headers: Record<string, string> = { "user-agent": "LoadTester/1.0 (discovery)" };
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;
  if (opts.body !== undefined) headers["content-length"] = String(Buffer.byteLength(opts.body));

  let current = assertUrlAllowed(url, allowPrivateNetworks);
  for (let hop = 0; ; hop++) {
    const res = await once(current, method, headers, opts.body, { maxBytes, allowPrivateNetworks }, deadline);
    const location = res.headers["location"];
    if (method === "GET" && res.status >= 300 && res.status < 400 && location) {
      if (hop >= maxRedirects) throw new SafeFetchError("Too many redirects");
      current = assertUrlAllowed(new URL(location, current), allowPrivateNetworks);
      continue;
    }
    return { ...res, url: current.toString() };
  }
}
