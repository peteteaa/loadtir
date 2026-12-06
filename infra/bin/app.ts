import { App, Tags } from "aws-cdk-lib";
import { NetworkStack } from "../lib/network-stack";
import { DataStack } from "../lib/data-stack";
import { AuthStack } from "../lib/auth-stack";
import { EngineStack } from "../lib/engine-stack";
import { ApiStack } from "../lib/api-stack";
import { WebStack } from "../lib/web-stack";
import { ObservabilityStack } from "../lib/observability-stack";

const app = new App();
// Region is fixed (PLAN.md). Account comes from the CLI's credentials when deploying.
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: "us-east-1" };

const network = new NetworkStack(app, "LtNetwork", { env });
new DataStack(app, "LtData", { env, network });
new AuthStack(app, "LtAuth", { env });
new EngineStack(app, "LtEngine", { env });
new ApiStack(app, "LtApi", { env });
new WebStack(app, "LtWeb", { env });
new ObservabilityStack(app, "LtObservability", { env });

Tags.of(app).add("project", "loadtester");
