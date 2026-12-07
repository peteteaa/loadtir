import { Annotations, CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as deploy from "aws-cdk-lib/aws-s3-deployment";
import type { WebRuntimeConfig } from "@lt/shared/api";
import type { Construct } from "constructs";
import fs from "node:fs";
import path from "node:path";
import type { ApiStack } from "./api-stack";
import type { AuthStack } from "./auth-stack";
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6 } from "./cloudflare-ips";
import { REPO_ROOT } from "./lambda";

export interface WebStackProps extends StackProps {
  auth: AuthStack;
  api: ApiStack;
  domain: string;
  webOrigin: string;
  turnstileSiteKey?: string;
}

/** Cloudflare's always-pass Turnstile site key. Testing only. */
export const TURNSTILE_TEST_SITE_KEY = "1x00000000000000000000AA";

export class WebStack extends Stack {
  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);
    const { auth, api, domain, webOrigin } = props;
    const custom = domain !== "example.com";

    const bucket = new s3.Bucket(this, "WebBucket", {
      // An S3 website endpoint behind Cloudflare needs bucket name == Host header.
      bucketName: custom ? `app.${domain}` : undefined,
      websiteIndexDocument: "index.html",
      websiteErrorDocument: "index.html", // SPA deep links
      blockPublicAccess: new s3.BlockPublicAccess({
        blockPublicAcls: true,
        ignorePublicAcls: true,
        blockPublicPolicy: false,
        restrictPublicBuckets: false,
      }),
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [bucket.arnForObjects("*")],
        principals: [new iam.AnyPrincipal()],
        conditions: { IpAddress: { "aws:SourceIp": [...CLOUDFLARE_IPV4, ...CLOUDFLARE_IPV6] } },
      }),
    );

    const dist = path.join(REPO_ROOT, "web", "dist");
    if (fs.existsSync(path.join(dist, "index.html"))) {
      const config: WebRuntimeConfig = {
        apiUrl: api.apiUrl,
        auth: {
          domain: auth.domainBaseUrl,
          clientId: auth.userPoolClient.userPoolClientId,
          googleEnabled: auth.googleEnabled,
        },
        // Falls back to the always-pass test key (testing only).
        turnstileSiteKey: props.turnstileSiteKey || TURNSTILE_TEST_SITE_KEY,
      };
      new deploy.BucketDeployment(this, "Deploy", {
        destinationBucket: bucket,
        sources: [deploy.Source.asset(dist), deploy.Source.jsonData("config.json", config)],
        prune: true,
        cacheControl: [deploy.CacheControl.noCache()],
        memoryLimit: 512,
      });
    } else {
      Annotations.of(this).addWarning(
        "web/dist not found: run pnpm --filter @lt/web build before deploying LtWeb",
      );
    }

    new CfnOutput(this, "WebsiteEndpoint", {
      value: bucket.bucketWebsiteDomainName,
      description: "CNAME target for app. in Cloudflare",
    });
    new CfnOutput(this, "WebOrigin", { value: webOrigin });
  }
}
