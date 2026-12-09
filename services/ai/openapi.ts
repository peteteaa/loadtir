/** Normalize an OpenAPI 3.0/3.1 or Swagger 2.0 document into DiscoveryDoc endpoints. */
import { parse as parseYaml } from "yaml";
import { DISCOVERY_LIMITS, type DocEndpoint, type DocMethod } from "./discovery-doc";

const METHODS: DocMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const MAX_REF_DEPTH = 8;
const MAX_EXAMPLE_DEPTH = 4;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const FORMAT_EXAMPLES: Record<string, string> = {
  "date-time": "2024-01-01T00:00:00Z",
  date: "2024-01-01",
  email: "user@example.com",
  uuid: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  uri: "https://example.com",
  url: "https://example.com",
  "uri-reference": "https://example.com",
  hostname: "example.com",
  ipv4: "192.0.2.1",
  ipv6: "2001:db8::1",
  time: "12:00:00",
  password: "Example-passw0rd",
  byte: "ZXhhbXBsZQ==",
};

function stringExample(s: Obj): string {
  const known = typeof s.format === "string" ? FORMAT_EXAMPLES[s.format] : undefined;
  if (known) return known;
  let v = "string";
  if (typeof s.minLength === "number" && v.length < s.minLength) v = v.padEnd(Math.min(s.minLength, 10000), "x");
  if (typeof s.maxLength === "number") v = v.slice(0, Math.max(0, s.maxLength));
  return v;
}

export function parseSpecText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    /* fall through to YAML */
  }
  return parseYaml(text, { maxAliasCount: 100 });
}

export interface NormalizedSpec {
  title: string | null;
  endpoints: DocEndpoint[];
  truncated: boolean;
  serverPath: string;
}

/** Normalize a servers[0].url / basePath value into a path prefix ("" when none). */
function normalizeServerPath(raw: string, variables?: unknown): string {
  let p = raw.trim().replace(/\{([^}]*)\}/g, (m, name: string) => {
    const v = isObj(variables) && isObj(variables[name]) ? variables[name].default : undefined;
    return typeof v === "string" ? v : m;
  });
  if (/[{}]/.test(p)) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(p)) {
    try {
      p = new URL(p).pathname;
    } catch {
      return "";
    }
  } else if (!p.startsWith("/")) {
    p = "/" + p.replace(/^\.\//, "");
  }
  p = p.replace(/[?#].*$/, "").replace(/\/+$/, "");
  return p;
}

const AUTH_MAX = 5;
const AUTH_CHARS = 160;

/**
 * The fixed word a header API key's value starts with, when the scheme's description spells it out:
 * QuickPizza's says 'Authorization token header with format "Token {16 chars}"', so "Token ".
 * Basic is left out: its value is base64 of user:password, which one typed-in token can't stand for.
 */
export function valuePrefix(description: unknown): string | null {
  if (typeof description !== "string") return null;
  const m = /\b(Bearer|Token|Bot|JWT|ApiKey|Api-Key)\s*[{<]/i.exec(description.slice(0, 500));
  return m ? `${m[1]} ` : null;
}

export function normalizeOpenApi(spec: unknown): NormalizedSpec | null {
  if (!isObj(spec) || !isObj(spec.paths)) return null;
  const root = spec;

  /** Resolve local $refs (chain depth-limited). Unresolvable refs yield undefined. */
  function deref(v: unknown): unknown {
    let cur = v;
    for (let i = 0; i < MAX_REF_DEPTH; i++) {
      if (!isObj(cur) || typeof cur.$ref !== "string") return cur;
      const ref = cur.$ref;
      if (!ref.startsWith("#/")) return undefined;
      let node: unknown = root;
      for (const part of ref.slice(2).split("/")) {
        const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
        node = isObj(node) || Array.isArray(node) ? (node as Obj)[key] : undefined;
      }
      cur = node;
    }
    return isObj(cur) && typeof cur.$ref === "string" ? undefined : cur;
  }

  function example(schema: unknown, depth = 0): unknown {
    const s = deref(schema);
    if (!isObj(s) || depth > MAX_EXAMPLE_DEPTH) return null;
    if (s.example !== undefined) return s.example;
    if (Array.isArray(s.examples) && s.examples.length) return s.examples[0];
    if (s.default !== undefined) return s.default;
    if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
    if (s.const !== undefined) return s.const;
    for (const key of ["allOf", "oneOf", "anyOf"] as const) {
      const list = s[key];
      if (Array.isArray(list) && list.length) {
        if (key === "allOf") {
          const merged: Obj = {};
          for (const part of list) {
            const e = example(part, depth + 1);
            if (isObj(e)) Object.assign(merged, e);
          }
          return merged;
        }
        return example(list[0], depth + 1);
      }
    }
    const type = Array.isArray(s.type) ? s.type.find((t) => t !== "null") : s.type;
    switch (type) {
      case "string":
        return stringExample(s);
      case "integer":
        return typeof s.minimum === "number" ? s.minimum : 1;
      case "number":
        return typeof s.minimum === "number" ? s.minimum : 1.5;
      case "boolean":
        return true;
      case "array":
        return s.items === undefined ? [] : [example(s.items, depth + 1)];
      case "object":
      default: {
        if (!isObj(s.properties)) return type === "object" ? {} : null;
        const out: Obj = {};
        for (const [k, v] of Object.entries(s.properties).slice(0, 25)) {
          const d = deref(v);
          if (isObj(d) && d.readOnly === true) continue;
          out[k] = example(v, depth + 1);
        }
        return out;
      }
    }
  }

  const schemes: Obj = isObj(root.components) && isObj(root.components.securitySchemes)
    ? root.components.securitySchemes
    : isObj(root.securityDefinitions)
      ? root.securityDefinitions
      : {};

  function describeScheme(name: string): string {
    const def = deref(schemes[name]);
    if (!isObj(def) || typeof def.type !== "string") return `"${name}" credentials (scheme not described in the spec)`;
    const type = def.type.toLowerCase();
    if (type === "apikey") {
      const n = typeof def.name === "string" ? def.name : name;
      if (def.in === "query") return `API key in query parameter "${n}"`;
      if (def.in === "cookie") return `API key in cookie "${n}"`;
      // The planner reads `sent as "<prefix><token>"` back (planner.ts tokenSlots).
      const prefix = valuePrefix(def.description);
      return `API key in header "${n}"${prefix ? `, sent as "${prefix}<token>"` : ""}`;
    }
    if (type === "basic") return "Authorization: Basic <base64 user:password>";
    if (type === "http") {
      const sch = typeof def.scheme === "string" ? def.scheme : "";
      if (sch.toLowerCase() === "bearer") return "Authorization: Bearer <token>";
      if (sch.toLowerCase() === "basic") return "Authorization: Basic <base64 user:password>";
      return `Authorization: ${sch || "Bearer"} <credentials>`;
    }
    if (type === "oauth2" || type === "openidconnect") return "OAuth2 access token (Authorization: Bearer <token>)";
    return `"${name}" credentials (scheme not described in the spec)`;
  }

  function authOf(op: Obj): string[] | null {
    const sec = Array.isArray(op.security) ? op.security : Array.isArray(root.security) ? root.security : [];
    if (sec.length === 0 || sec.some((r) => isObj(r) && Object.keys(r).length === 0)) return null;
    const out: string[] = [];
    for (const req of sec) {
      if (!isObj(req)) continue;
      const names = Object.keys(req);
      if (names.length === 0) continue;
      out.push(names.map(describeScheme).join(" + ").slice(0, AUTH_CHARS));
      if (out.length >= AUTH_MAX) break;
    }
    return out.length ? out : null;
  }

  function typeOf(schema: unknown): string | null {
    const s = deref(schema);
    if (!isObj(s)) return null;
    const t = Array.isArray(s.type) ? s.type.filter((x) => x !== "null").join("|") : s.type;
    return typeof t === "string" && t ? t : null;
  }

  const title = isObj(root.info) && typeof root.info.title === "string" ? root.info.title.slice(0, 200) : null;
  let serverPath = "";
  if (Array.isArray(root.servers) && isObj(root.servers[0]) && typeof root.servers[0].url === "string") {
    serverPath = normalizeServerPath(root.servers[0].url, root.servers[0].variables);
  } else if (typeof root.basePath === "string") {
    serverPath = normalizeServerPath(root.basePath);
  }
  const endpoints: DocEndpoint[] = [];
  let truncated = false;

  outer: for (const [path, rawItem] of Object.entries(root.paths as Obj)) {
    const item = deref(rawItem);
    if (!isObj(item) || !path.startsWith("/")) continue;
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of METHODS) {
      const op = deref(item[method.toLowerCase()]);
      if (!isObj(op)) continue;
      if (endpoints.length >= DISCOVERY_LIMITS.maxEndpoints) {
        truncated = true;
        break outer;
      }
      // Operation-level parameters override path-level ones with the same name+in.
      const byKey = new Map<string, Obj>();
      for (const raw of [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
        const p = deref(raw);
        if (!isObj(p) || typeof p.name !== "string" || (p.in !== "path" && p.in !== "query" && p.in !== "header")) continue;
        if (p.in === "header" && ["accept", "content-type", "authorization"].includes(p.name.toLowerCase())) continue;
        byKey.set(`${p.in}:${p.name}`, p);
      }
      const parameters: DocEndpoint["parameters"] = [...byKey.values()].map((p) => {
        const schema = p.schema ?? p; // Swagger 2.0 puts type/default on the parameter itself
        const ex = p.example !== undefined ? p.example : example(schema);
        return {
          name: p.name as string,
          in: p.in as "path" | "query" | "header",
          required: p.in === "path" ? true : p.required === true,
          type: typeOf(schema),
          example: ex,
        };
      });

      let requestBody: DocEndpoint["requestBody"] = null;
      const rb = deref(op.requestBody);
      if (isObj(rb) && isObj(rb.content)) {
        const types = Object.keys(rb.content);
        const ct = types.find((t) => t.includes("json")) ?? types[0];
        if (ct) {
          const media = deref((rb.content as Obj)[ct]);
          if (isObj(media)) {
            let ex: unknown = media.example;
            if (ex === undefined && isObj(media.examples)) {
              const first = deref(Object.values(media.examples)[0]);
              if (isObj(first)) ex = first.value;
            }
            requestBody = { contentType: ct, json: /json/i.test(ct), example: ex !== undefined ? ex : example(media.schema) };
          }
        }
      } else {
        // Swagger 2.0: in: body parameter
        for (const raw of [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
          const p = deref(raw);
          if (isObj(p) && p.in === "body") {
            const consumes = (Array.isArray(op.consumes) ? op.consumes : Array.isArray(root.consumes) ? root.consumes : []) as unknown[];
            const strs = consumes.filter((c): c is string => typeof c === "string");
            const ct = strs.find((c) => c.toLowerCase().includes("json")) ?? strs[0] ?? "application/json";
            requestBody = { contentType: ct, json: /json/i.test(ct), example: p.example ?? example(p.schema) };
          }
        }
      }

      const rawSummary = op.summary ?? op.description ?? op.operationId;
      const summary = typeof rawSummary === "string" && rawSummary.trim() ? rawSummary.trim().slice(0, DISCOVERY_LIMITS.summaryChars) : null;
      endpoints.push({ method, path, summary, parameters, requestBody, auth: authOf(op) });
    }
  }
  return { title, endpoints, truncated, serverPath };
}
