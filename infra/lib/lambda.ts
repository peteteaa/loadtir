import { Duration, RemovalPolicy } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** What an in-VPC Lambda needs to reach Postgres. `password` is a deploy-time dynamic reference. */
export interface DbConnection {
  host: string;
  port: string;
  name: string;
  user: string;
  password: string;
}

export interface VpcPlacement {
  vpc: ec2.IVpc;
  securityGroup: ec2.ISecurityGroup;
  db: DbConnection;
}

export interface LtFunctionProps {
  /** Path under services/, e.g. "engine/migrate.ts". The module must export `handler`. */
  entry: string;
  description?: string;
  timeout?: Duration;
  memorySize?: number;
  environment?: Record<string, string>;
  /** Set for "data" Lambdas that talk to RDS. They get no internet (PLAN.md, change 1). */
  vpc?: VpcPlacement;
}

/** Node 22 on arm64, bundled locally with esbuild, two-week logs, DB env when in the VPC. */
export class LtFunction extends NodejsFunction {
  /** The `entry` prop, e.g. "api/targets.ts" (used by scripts/export-manual.ts). */
  readonly entry: string;

  constructor(scope: Construct, id: string, props: LtFunctionProps) {
    const vpcEnv: Record<string, string> = props.vpc
      ? {
          DB_HOST: props.vpc.db.host,
          DB_PORT: props.vpc.db.port,
          DB_NAME: props.vpc.db.name,
          DB_USER: props.vpc.db.user,
          DB_PASSWORD: props.vpc.db.password,
          // The runtime ships the RDS CA bundle here but only loads it when asked (see pool.ts).
          NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
        }
      : {};
    super(scope, id, {
      entry: path.join(REPO_ROOT, "services", props.entry),
      handler: "handler",
      description: props.description,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: props.memorySize ?? 256,
      timeout: props.timeout ?? Duration.seconds(30),
      projectRoot: REPO_ROOT,
      depsLockFilePath: path.join(REPO_ROOT, "pnpm-lock.yaml"),
      bundling: {
        target: "node22",
        minify: true,
        sourceMap: true,
        // The Node 22 runtime includes AWS SDK v3.
        externalModules: ["@aws-sdk/*"],
      },
      environment: { NODE_OPTIONS: "--enable-source-maps", ...vpcEnv, ...props.environment },
      logGroup: new logs.LogGroup(scope, `${id}Logs`, {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      ...(props.vpc && {
        vpc: props.vpc.vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        securityGroups: [props.vpc.securityGroup],
      }),
    });
    this.entry = props.entry;
  }
}
