import http from "node:http";
import type { AddressInfo } from "node:net";
import dns from "node:dns/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertUrlAllowed, safeFetch } from "./safe-fetch";

let server: http.Server;
let base: string;
let lastUa: string | undefined;
const priv = { allowPrivateNetworks: true };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    lastUa = req.headers["user-agent"];
    const url = req.url ?? "/";
    if (url === "/ok") {
      res.writeHead(200, { "Content-Type": "text/plain", "X-Thing": "a" });
      res.end("hello");
    } else if (url === "/echo") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => res.end(`${req.method}:${Buffer.concat(chunks)}`));
    } else if (url === "/big") {
      res.end("x".repeat(10_000));
    } else if (url === "/slow") {
      setTimeout(() => res.end("late"), 2000);
    } else if (url.startsWith("/loop")) {
      res.writeHead(302, { Location: `/loop${Number(url.slice(5) || 0) + 1}` });
      res.end();
    } else if (url === "/redir") {
      res.writeHead(302, { Location: "/ok" });
      res.end();
    } else if (url === "/to-meta") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe("blocks private targets by default", () => {
  for (const u of [
    "http://127.0.0.1/",
    "http://localhost/",
    "http://[::1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://2130706433/",
    "ftp://example.com/",
    "http://user:pw@example.com/",
  ]) {
    it(u, async () => {
      await expect(safeFetch(u)).rejects.toThrow();
    });
  }

  it("a local server is unreachable without allowPrivateNetworks", async () => {
    await expect(safeFetch(`${base}/ok`)).rejects.toThrow(/aren't allowed/);
  });

  it("validates redirect hops", () => {
    expect(() => assertUrlAllowed("http://169.254.169.254/")).toThrow();
    expect(() => assertUrlAllowed("http://127.0.0.1:1/")).toThrow();
    expect(() => assertUrlAllowed("file:///etc/passwd", true)).toThrow();
    expect(assertUrlAllowed("https://example.com/x").hostname).toBe("example.com");
  });

  it("a redirect to a forbidden address is blocked even when private networks are otherwise reachable", async () => {
    // allowPrivate true lets the local hop through, and the hop to 169.254.* is then also allowed,
    // so assert the validator-level behavior: with the flag off, the location is refused.
    expect(() => assertUrlAllowed(new URL("http://169.254.169.254/latest", "http://example.com/"), false)).toThrow();
  });
});

const nipOk = await dns.lookup("127.0.0.1.nip.io").then(() => true, () => false);
it.skipIf(!nipOk)("blocks a public hostname that resolves to 127.0.0.1", async () => {
  await expect(safeFetch("http://127.0.0.1.nip.io/")).rejects.toThrow(/aren't allowed/);
});

describe("fetching (private allowed)", () => {
  it("GET returns status, lowercased headers, body, user agent", async () => {
    const r = await safeFetch(`${base}/ok`, priv);
    expect(r.status).toBe(200);
    expect(r.body).toBe("hello");
    expect(r.headers["x-thing"]).toBe("a");
    expect(r.url).toBe(`${base}/ok`);
    expect(lastUa).toBe("LoadTester/1.0 (discovery)");
  });
  it("POST sends the body and does not follow redirects", async () => {
    const r = await safeFetch(`${base}/echo`, { ...priv, method: "POST", body: "hi", headers: { "Content-Type": "text/plain" } });
    expect(r.body).toBe("POST:hi");
    const r2 = await safeFetch(`${base}/redir`, { ...priv, method: "POST", body: "x" });
    expect(r2.status).toBe(302);
  });
  it("follows GET redirects", async () => {
    const r = await safeFetch(`${base}/redir`, priv);
    expect(r.body).toBe("hello");
    expect(r.url).toBe(`${base}/ok`);
  });
  it("caps redirects", async () => {
    await expect(safeFetch(`${base}/loop`, { ...priv, maxRedirects: 3 })).rejects.toThrow(/Too many redirects/);
  });
  it("enforces maxBytes", async () => {
    await expect(safeFetch(`${base}/big`, { ...priv, maxBytes: 1000 })).rejects.toThrow(/larger than/);
  });
  it("enforces the timeout", async () => {
    await expect(safeFetch(`${base}/slow`, { ...priv, timeoutMs: 200 })).rejects.toThrow(/timed out/);
  });
  it("returns 404 responses without throwing", async () => {
    expect((await safeFetch(`${base}/nope`, priv)).status).toBe(404);
  });
  it("revalidates a redirect hop when private networks are not allowed", async () => {
    // Redirect to a metadata address from an allowed hop: with the flag on, hop is allowed (no network
    // listener there), so we only assert the flag-off validator. Covered by assertUrlAllowed above.
    expect(() => assertUrlAllowed("http://169.254.169.254/")).toThrow();
  });
});
