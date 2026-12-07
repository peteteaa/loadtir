import { Tags, type App } from "aws-cdk-lib";
import { ApiStack } from "./api-stack";
import { AuthStack } from "./auth-stack";
import { DataStack } from "./data-stack";
import { EngineStack } from "./engine-stack";
import { NetworkStack } from "./network-stack";
import { ObservabilityStack } from "./observability-stack";
import { WebStack } from "./web-stack";

export function buildApp(app: App) {
  const ctx = (key: string, dflt: string): string => {
    const v = app.node.tryGetContext(key);
    return typeof v === "string" ? v : dflt;
  };
  const domain = ctx("domain", "example.com");
  const alertEmail = ctx("alertEmail", "");
  const googleClientId = ctx("googleClientId", "");
  const googleClientSecretName = ctx("googleClientSecretName", "");
  const geminiSecretName = ctx("geminiSecretName", "");
  const geminiModel = ctx("geminiModel", "");
  const turnstileSecretName = ctx("turnstileSecretName", "");
  const turnstileSiteKey = ctx("turnstileSiteKey", "");
  const authDomainPrefix = ctx("authDomainPrefix", "");
  const webOrigin = `https://app.${domain}`;

  // Region is fixed (PLAN.md). Account comes from the CLI's credentials when deploying.
  const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: "us-east-1" };

  const network = new NetworkStack(app, "LtNetwork", { env });
  const data = new DataStack(app, "LtData", { env, network });
  const auth = new AuthStack(app, "LtAuth", { env, webOrigin, googleClientId, googleClientSecretName, authDomainPrefix });
  const engine = new EngineStack(app, "LtEngine", { env, network, data, geminiSecretName, geminiModel });
  const api = new ApiStack(app, "LtApi", { env, network, data, auth, engine, webOrigin, domain, turnstileSecretName });
  const web = new WebStack(app, "LtWeb", { env, auth, api, domain, webOrigin, turnstileSiteKey });
  const observability = new ObservabilityStack(app, "LtObservability", { env, data, engine, api, alertEmail });

  Tags.of(app).add("project", "loadtester");
  return { network, data, auth, engine, api, web, observability };
}
