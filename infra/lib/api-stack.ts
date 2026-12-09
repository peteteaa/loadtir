import { CfnOutput, Duration, Stack, SecretValue, type StackProps } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import type { Construct } from "constructs";
import type { AuthStack } from "./auth-stack";
import type { DataStack } from "./data-stack";
import type { EngineStack } from "./engine-stack";
import { LtFunction } from "./lambda";
import type { NetworkStack } from "./network-stack";

export interface ApiStackProps extends StackProps {
  network: NetworkStack;
  data: DataStack;
  auth: AuthStack;
  engine: EngineStack;
  webOrigin: string;
  domain: string;
  turnstileSecretName?: string;
}

/** Cloudflare's documented always-pass Turnstile secret. Testing only. */
export const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";

export class ApiStack extends Stack {
  readonly apiUrl: string;
  readonly functions: LtFunction[];

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const { network, data, auth, engine, webOrigin, domain } = props;
    const vpc = { vpc: network.vpc, securityGroup: network.lambdaSg, db: data.dbConnection };
    const CORS_ORIGINS = `${webOrigin},http://localhost:5173`;
    const s = (n: number) => Duration.seconds(n);

    const apiFn = new LtFunction(this, "ApiFn", {
      entry: "api/api.ts",
      description: "HTTP routes (targets, tests, runs) and the tests-insert / runs-create data invokes",
      timeout: s(15),
      environment: { CORS_ORIGINS },
      vpc,
    });

    const createTest = new LtFunction(this, "CreateTestFn", {
      entry: "api/create-test.ts",
      timeout: s(20),
      environment: {
        CORS_ORIGINS,
        // Without a secret configured, use Cloudflare's always-pass test secret (testing only).
        TURNSTILE_SECRET: props.turnstileSecretName
          ? SecretValue.secretsManager(props.turnstileSecretName).unsafeUnwrap()
          : TURNSTILE_TEST_SECRET,
        API_FN: apiFn.functionName,
        ENGINE_FN: engine.engineFn.functionName,
        PLANNING_SM_ARN: engine.planningStateMachine.stateMachineArn,
      },
    });
    apiFn.grantInvoke(createTest);
    engine.engineFn.grantInvoke(createTest);
    engine.planningStateMachine.grantStartExecution(createTest);

    const approveRun = new LtFunction(this, "ApproveRunFn", {
      entry: "api/approve-run.ts",
      timeout: s(20),
      environment: {
        CORS_ORIGINS,
        API_FN: apiFn.functionName,
        ENGINE_FN: engine.engineFn.functionName,
        RUN_SM_ARN: engine.runStateMachine.stateMachineArn,
        DATA_BUCKET: data.dataBucket.bucketName,
      },
    });
    // The run's auth token is parked here until render-script (in the VPC) reads and deletes it.
    data.dataBucket.grantPut(approveRun, "runs/*");
    apiFn.grantInvoke(approveRun);
    engine.engineFn.grantInvoke(approveRun);
    engine.runStateMachine.grantStartExecution(approveRun);

    this.functions = [apiFn, createTest, approveRun];

    const origins = [webOrigin, "http://localhost:5173"];
    const api = new apigw.RestApi(this, "Api", {
      restApiName: "loadtester",
      endpointTypes: [apigw.EndpointType.REGIONAL],
      cloudWatchRole: false,
      deployOptions: { stageName: "v1", throttlingRateLimit: 20, throttlingBurstLimit: 40 },
      defaultCorsPreflightOptions: {
        allowOrigins: origins,
        allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allowHeaders: ["Authorization", "Content-Type"],
        maxAge: Duration.hours(1),
      },
    });
    const authorizer = new apigw.CognitoUserPoolsAuthorizer(this, "Authorizer", {
      cognitoUserPools: [auth.userPool],
    });
    const secured: apigw.MethodOptions = {
      authorizer,
      authorizationType: apigw.AuthorizationType.COGNITO,
    };
    const proxy = (fn: LtFunction) => new apigw.LambdaIntegration(fn);

    const targetsR = api.root.addResource("targets");
    targetsR.addMethod("GET", proxy(apiFn), secured);
    targetsR.addMethod("POST", proxy(apiFn), secured);
    const targetR = targetsR.addResource("{id}");
    targetR.addMethod("GET", proxy(apiFn), secured);
    targetR.addMethod("DELETE", proxy(apiFn), secured);

    const testsR = api.root.addResource("tests");
    testsR.addMethod("GET", proxy(apiFn), secured);
    testsR.addMethod("POST", proxy(createTest), secured);
    const testR = testsR.addResource("{id}");
    testR.addMethod("GET", proxy(apiFn), secured);
    testR.addMethod("DELETE", proxy(apiFn), secured);
    testR.addResource("plan").addMethod("PUT", proxy(apiFn), secured);
    testR.addResource("runs").addMethod("POST", proxy(approveRun), secured);

    const runR = api.root.addResource("runs").addResource("{id}");
    runR.addMethod("GET", proxy(apiFn), secured);
    runR.addResource("results").addMethod("GET", proxy(apiFn), secured);

    // So the SPA can read authorizer 401s / throttling 429s.
    const corsHeader = { "Access-Control-Allow-Origin": "'*'" };
    api.addGatewayResponse("Default4xx", { type: apigw.ResponseType.DEFAULT_4XX, responseHeaders: corsHeader });
    api.addGatewayResponse("Default5xx", { type: apigw.ResponseType.DEFAULT_5XX, responseHeaders: corsHeader });

    if (domain !== "example.com") {
      const apiHost = `api.${domain}`;
      // No hosted zone: add the validation CNAME in Cloudflare while the deploy waits.
      const cert = new acm.Certificate(this, "Cert", {
        domainName: apiHost,
        validation: acm.CertificateValidation.fromDns(),
      });
      const dn = api.addDomainName("Domain", {
        domainName: apiHost,
        certificate: cert,
        endpointType: apigw.EndpointType.REGIONAL,
        securityPolicy: apigw.SecurityPolicy.TLS_1_2,
      });
      new CfnOutput(this, "ApiCnameTarget", {
        value: dn.domainNameAliasDomainName,
        description: "Point the api. CNAME in Cloudflare here (SSL mode Full strict)",
      });
      this.apiUrl = `https://${apiHost}`;
    } else {
      this.apiUrl = api.url.replace(/\/$/, "");
    }
    new CfnOutput(this, "ApiUrl", { value: this.apiUrl });
  }
}
