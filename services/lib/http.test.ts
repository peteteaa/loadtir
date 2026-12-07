import { describe, expect, it, vi } from "vitest";
import { AppError } from "./app-errors";
import { apiHandler } from "./http";
import { apiEvent } from "./testing";

const env = { CORS_ORIGINS: "https://app.example.com, http://localhost:5173" };
const echo = apiHandler(async (r) => ({ status: 200, body: { caller: r.caller, route: r.route, id: r.id, body: r.body } }), env);

describe("apiHandler", () => {
  it("echoes CORS only for listed origins (case-insensitive header name)", async () => {
    const ok = await echo(apiEvent({ method: "GET", resource: "/x", headers: { ORIGIN: "https://app.example.com" } }));
    expect(ok.headers).toMatchObject({ "Access-Control-Allow-Origin": "https://app.example.com", Vary: "Origin", "Cache-Control": "no-store", "Content-Type": "application/json" });
    const bad = await echo(apiEvent({ method: "GET", resource: "/x", headers: { Origin: "https://evil.example.com" } }));
    expect(bad.headers).not.toHaveProperty("Access-Control-Allow-Origin");
    const none = await echo(apiEvent({ method: "GET", resource: "/x" }));
    expect(none.headers).not.toHaveProperty("Access-Control-Allow-Origin");
  });

  it("401s without claims", async () => {
    const res = await echo(apiEvent({ method: "GET", resource: "/x", sub: null }));
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "Unauthorized" });
  });

  it("passes caller, route and id; parses base64 bodies", async () => {
    const res = await echo(apiEvent({ method: "POST", resource: "/t/{id}", id: "abc", body: { a: 1 }, base64: true }));
    expect(JSON.parse(res.body)).toEqual({ caller: { sub: "alice-sub", email: "alice@example.com" }, route: "POST /t/{id}", id: "abc", body: { a: 1 } });
  });

  it("rejects oversized and invalid bodies with 400", async () => {
    const big = await echo(apiEvent({ method: "POST", resource: "/x", rawBody: JSON.stringify({ s: "x".repeat(70_000) }) }));
    expect(big.statusCode).toBe(400);
    expect(JSON.parse(big.body).error).toBe("Request body too large");
    const bad = await echo(apiEvent({ method: "POST", resource: "/x", rawBody: "{nope" }));
    expect(bad.statusCode).toBe(400);
    expect(JSON.parse(bad.body).error).toBe("Invalid JSON body");
  });

  it("maps AppError to its status and details; 204 has an empty body", async () => {
    const h = apiHandler(async () => {
      throw new AppError(429, "Too many", ["a", "b"]);
    }, env);
    const res = await h(apiEvent({ method: "GET", resource: "/x" }));
    expect(res.statusCode).toBe(429);
    expect(JSON.parse(res.body)).toEqual({ error: "Too many", details: ["a", "b"] });
    const empty = await apiHandler(async () => ({ status: 204 }), env)(apiEvent({ method: "DELETE", resource: "/x" }));
    expect(empty).toMatchObject({ statusCode: 204, body: "" });
  });

  it("hides unexpected error messages behind a 500", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = apiHandler(async () => {
      throw new Error("password=hunter2");
    }, env);
    const res = await h(apiEvent({ method: "GET", resource: "/x" }));
    spy.mockRestore();
    expect(res.statusCode).toBe(500);
    expect(res.body).toBe(JSON.stringify({ error: "Internal error" }));
  });
});
