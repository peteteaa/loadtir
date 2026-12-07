/**
 * The runner image end to end: two containers (one per shard) fetch the rendered script from a
 * local stand-in for the presigned GET, run k6 against the demo target on the host, and PUT their
 * summaries to a local stand-in for the presigned PUT. Then the summaries are merged.
 *
 * Skipped unless Docker is running and demo-target/ is checked out (it's a local-only fixture).
 * Builds runner/ as lt-runner:test (cached after the first build). Takes ~30 s.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Plan } from "@lt/shared/plan";
import { mergeRun } from "./merge";
import { renderScript } from "./render";

const run = promisify(execFile);
const RUNNER_DIR = fileURLToPath(new URL("../../runner", import.meta.url));
const DEMO_SERVER = fileURLToPath(new URL("../../demo-target/src/server.ts", import.meta.url));
const IMAGE = "lt-runner:test";

const dockerUp = (() => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
})();

type DemoServer = { server: Server; close(): Promise<void> };
type CreateDemoServer = (opts?: { latencyScale?: number }) => DemoServer;

const listen = (server: Server) =>
  new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port)));

describe.skipIf(!dockerUp || !existsSync(DEMO_SERVER))("runner image", () => {
  let demo: DemoServer;
  let demoPort: number;
  // Stand-in for S3: GET /script.js, PUT /summary/<shard>.
  let script = "";
  const uploads = new Map<number, unknown>();
  const bucket = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/script.js") {
      res.writeHead(200, { "content-type": "application/javascript" }).end(script);
      return;
    }
    const m = req.url?.match(/^\/summary\/(\d+)$/);
    if (req.method === "PUT" && m) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        uploads.set(Number(m[1]), JSON.parse(body));
        res.writeHead(200).end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  let bucketPort: number;

  beforeAll(async () => {
    await run("docker", ["build", "-q", "-t", IMAGE, RUNNER_DIR], { timeout: 300_000 });
    const { createDemoServer } = (await import(/* @vite-ignore */ DEMO_SERVER)) as { createDemoServer: CreateDemoServer };
    demo = createDemoServer();
    demoPort = await listen(demo.server);
    bucketPort = await listen(bucket);
  }, 320_000);

  afterAll(async () => {
    await demo?.close();
    await new Promise((r) => bucket.close(r));
  });

  it("two shards in containers produce summaries that merge into the planned load", async () => {
    const plan: Plan = {
      version: 1,
      title: "Runner image check",
      targetKind: "rest",
      shards: 2,
      load: { startRps: 10, stages: [{ durationSec: 4, targetRps: 30 }, { durationSec: 6, targetRps: 30 }], maxVUs: 40 },
      steps: [
        { id: "list", kind: "http", method: "GET", path: "/products", weight: 4 },
        { id: "report", kind: "http", method: "GET", path: "/reports/sales", weight: 1 },
      ],
    };
    // Containers reach the host through Docker Desktop's host.docker.internal (a private address),
    // so this render has to skip the IP blocklist. Production renders never do.
    script = renderScript(plan, { kind: "rest", baseUrl: `http://host.docker.internal:${demoPort}` }, { allowPrivateNetworks: true }).script;
    uploads.clear();

    const host = `http://host.docker.internal:${bucketPort}`;
    const results = await Promise.all(
      [0, 1].map((i) =>
        run("docker", [
          "run", "--rm",
          "-e", `LT_SCRIPT_URL=${host}/script.js`,
          "-e", `LT_SUMMARY_URL=${host}/summary/${i}`,
          "-e", `LT_SHARD=${i}`,
          IMAGE,
        ], { timeout: 120_000 }),
      ),
    );
    for (const r of results) expect(r.stdout).toMatch(/shard \d: done/);

    const { result } = mergeRun(plan, [uploads.get(0), uploads.get(1)]);
    expect(result.missingShards).toEqual([]);
    // (10+30)/2·4 + 30·6 = 260 requests across both containers.
    expect(result.totals.requests).toBeGreaterThan(260 * 0.9);
    expect(result.totals.requests).toBeLessThan(260 * 1.1);
    expect(result.totals.errors).toBe(0);
    const p95 = (id: string) => result.steps.find((s) => s.stepId === id)!.p95Ms!;
    expect(p95("report")).toBeGreaterThan(5 * p95("list"));
  }, 180_000);

  it("exits non-zero and uploads nothing when the script can't be fetched", async () => {
    uploads.clear();
    const err = await run("docker", [
      "run", "--rm",
      "-e", `LT_SCRIPT_URL=http://host.docker.internal:${bucketPort}/missing.js`,
      "-e", `LT_SUMMARY_URL=http://host.docker.internal:${bucketPort}/summary/0`,
      "-e", "LT_SHARD=0",
      IMAGE,
    ]).catch((e) => e);
    expect(err.code).not.toBe(0);
    expect(uploads.size).toBe(0);
  }, 60_000);
});
