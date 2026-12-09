import { describe, expect, it } from "vitest";
import { tokenCurl } from "./authScript";

const base = "https://host/base/";

describe("tokenCurl", () => {
  it("builds a POST with a JSON body", () => {
    expect(tokenCurl(base, { method: "POST", path: "/api/users/token/login", body: { username: "<USERNAME>", password: "<PASSWORD>" }, tokenField: "token" })).toBe(
      `curl -sS -X POST 'https://host/base/api/users/token/login' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"username":"<USERNAME>","password":"<PASSWORD>"}'`,
    );
  });
  it("builds a GET without a body", () => {
    expect(tokenCurl("https://host", { method: "GET", path: "/path", tokenField: "t" })).toBe("curl -sS 'https://host/path'");
  });
  it("escapes single quotes", () => {
    const c = tokenCurl(base, { method: "POST", path: "/x", body: { a: "it's" }, tokenField: "t" })!;
    expect(c).toContain(`-d '{"a":"it'\\''s"}'`);
  });
  it("keeps shell metacharacters inside single quotes", () => {
    const c = tokenCurl(base, { method: "POST", path: "/x", body: { a: "$(rm -rf /); `id`" }, tokenField: "t" })!;
    expect(c).toContain(`-d '{"a":"$(rm -rf /); \`id\`"}'`);
  });
  it("rejects other origins", () => {
    // "//evil.com/x" stays a path on the base host once the base is prepended
    expect(tokenCurl("https://host", { method: "GET", path: "//evil.com/x", tokenField: "t" })).toBe("curl -sS 'https://host//evil.com/x'");
    expect(tokenCurl("https://host", { method: "GET", path: ":99@evil.com/x", tokenField: "t" })).toBeNull();
    expect(tokenCurl("https://host", { method: "GET", path: "@evil.com/x", tokenField: "t" })).toBeNull();
    expect(tokenCurl("ftp://host", { method: "GET", path: "/x", tokenField: "t" })).toBeNull();
    expect(tokenCurl("not a url", { method: "GET", path: "/x", tokenField: "t" })).toBeNull();
  });
});
