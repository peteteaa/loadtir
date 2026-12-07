import {
  AdminLinkProviderForUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  type UserType,
} from "@aws-sdk/client-cognito-identity-provider";
import type { PreSignUpTriggerEvent } from "aws-lambda";

export interface Deps {
  cognito: () => CognitoIdentityProviderClient;
}

let client: CognitoIdentityProviderClient | undefined;
export const defaultDeps: Deps = { cognito: () => (client ??= new CognitoIdentityProviderClient({})) };

const PROVIDERS: Record<string, string> = { google: "Google" };

async function usersWithEmail(c: CognitoIdentityProviderClient, userPoolId: string, email: string): Promise<UserType[]> {
  const res = await c.send(new ListUsersCommand({ UserPoolId: userPoolId, Filter: `email = "${email}"`, Limit: 20 }));
  return res.Users ?? [];
}

const attr = (u: UserType, name: string) => u.Attributes?.find((a) => a.Name === name)?.Value;

export function makeHandler(deps: Deps) {
  return async (event: PreSignUpTriggerEvent): Promise<PreSignUpTriggerEvent> => {
    const email = event.request.userAttributes?.email;
    const usable = typeof email === "string" && email !== "" && !/["\\]/.test(email);

    if (event.triggerSource === "PreSignUp_ExternalProvider") {
      // Only link when the provider vouches for the email. Otherwise anyone who can get an
      // unverified "victim@example.com" identity from the provider would land in the victim's account.
      if (!usable || event.request.userAttributes.email_verified !== "true") return event;
      const sep = event.userName.indexOf("_");
      if (sep < 1) return event;
      const providerName = PROVIDERS[event.userName.slice(0, sep).toLowerCase()];
      const subject = event.userName.slice(sep + 1);
      if (!providerName || !subject) return event;

      const c = deps.cognito();
      const users = await usersWithEmail(c, event.userPoolId, email);
      const native = users.find(
        (u) => u.UserStatus === "CONFIRMED" && attr(u, "email_verified") === "true" && u.Username,
      );
      if (native) {
        await c.send(
          new AdminLinkProviderForUserCommand({
            UserPoolId: event.userPoolId,
            DestinationUser: { ProviderName: "Cognito", ProviderAttributeValue: native.Username },
            SourceUser: { ProviderName: providerName, ProviderAttributeName: "Cognito_Subject", ProviderAttributeValue: subject },
          }),
        );
        event.response.autoConfirmUser = true;
        event.response.autoVerifyEmail = true;
      }
      return event;
    }

    if (event.triggerSource === "PreSignUp_SignUp") {
      if (!usable) return event;
      const users = await usersWithEmail(deps.cognito(), event.userPoolId, email);
      if (users.some((u) => u.UserStatus === "EXTERNAL_PROVIDER")) {
        throw new Error("An account with this email already exists. Continue with Google instead.");
      }
    }
    return event;
  };
}

export const handler = makeHandler(defaultDeps);
