import { describe, expect, it } from "vitest";
import type { PreSignUpTriggerEvent } from "aws-lambda";
import { makeHandler } from "./pre-signup";
import { fakeClient } from "../lib/testing";

const ev = (triggerSource: string, userName: string, attrs: Record<string, string>) =>
  ({ triggerSource, userName, userPoolId: "pool-1", request: { userAttributes: attrs }, response: {} }) as unknown as PreSignUpTriggerEvent;

const native = (verified: string, status = "CONFIRMED") => ({
  Username: "native-uuid",
  UserStatus: status,
  Attributes: [{ Name: "email_verified", Value: verified }],
});

function setup(users: unknown[]) {
  const c = fakeClient((name) => (name === "ListUsersCommand" ? { Users: users } : {}));
  return { c, handler: makeHandler({ cognito: () => c as never }) };
}

describe("pre-signup", () => {
  it("links a Google user to a verified, confirmed native user", async () => {
    const { c, handler } = setup([native("true")]);
    const out = await handler(ev("PreSignUp_ExternalProvider", "google_1234", { email: "a@b.com", email_verified: "true" }));
    expect(c.sent[0]!.input.Filter).toBe('email = "a@b.com"');
    expect(c.sent[1]!.name).toBe("AdminLinkProviderForUserCommand");
    expect(c.sent[1]!.input).toMatchObject({
      UserPoolId: "pool-1",
      DestinationUser: { ProviderName: "Cognito", ProviderAttributeValue: "native-uuid" },
      SourceUser: { ProviderName: "Google", ProviderAttributeName: "Cognito_Subject", ProviderAttributeValue: "1234" },
    });
    expect(out.response).toMatchObject({ autoConfirmUser: true, autoVerifyEmail: true });
  });

  it("never links when the provider hasn't verified the email (account takeover guard)", async () => {
    for (const attrs of [{ email: "a@b.com" }, { email: "a@b.com", email_verified: "false" }] as Record<string, string>[]) {
      const { c, handler } = setup([native("true")]);
      const out = await handler(ev("PreSignUp_ExternalProvider", "Google_1_2", attrs));
      expect(c.sent).toEqual([]);
      expect(out.response.autoConfirmUser).toBeUndefined();
      expect(out.response.autoVerifyEmail).toBeUndefined();
    }
  });

  it("doesn't link to unverified or unconfirmed native users", async () => {
    for (const u of [native("false"), native("true", "UNCONFIRMED"), native("true", "EXTERNAL_PROVIDER")]) {
      const { c, handler } = setup([u]);
      const out = await handler(ev("PreSignUp_ExternalProvider", "Google_1234", { email: "a@b.com", email_verified: "true" }));
      expect(c.sent.map((s) => s.name)).toEqual(["ListUsersCommand"]);
      expect(out.response.autoConfirmUser).toBeUndefined();
    }
  });

  it("skips emails that could break the filter", async () => {
    const { c, handler } = setup([native("true")]);
    await handler(ev("PreSignUp_ExternalProvider", "Google_1", { email: 'a"b@c.com' }));
    expect(c.sent).toHaveLength(0);
  });

  it("rejects a native sign-up when an external user has the email", async () => {
    const { handler } = setup([{ Username: "Google_1", UserStatus: "EXTERNAL_PROVIDER" }]);
    await expect(handler(ev("PreSignUp_SignUp", "a@b.com", { email: "a@b.com" }))).rejects.toThrow(/Continue with Google/);
  });

  it("allows a native sign-up otherwise, and ignores other triggers", async () => {
    const { handler } = setup([native("true")]);
    const e = ev("PreSignUp_SignUp", "a@b.com", { email: "a@b.com" });
    expect(await handler(e)).toBe(e);
    const e2 = ev("PreSignUp_AdminCreateUser", "a@b.com", { email: "a@b.com" });
    expect(await handler(e2)).toBe(e2);
  });
});
