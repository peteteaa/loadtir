import { CfnOutput, CustomResource, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as rds from "aws-cdk-lib/aws-rds";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as cr from "aws-cdk-lib/custom-resources";
import { MIGRATIONS } from "@lt/shared/db/migrations";
import type { Construct } from "constructs";
import { createHash } from "node:crypto";
import { LtFunction, type DbConnection } from "./lambda";
import type { NetworkStack } from "./network-stack";

export interface DataStackProps extends StackProps {
  network: NetworkStack;
}

const DB_NAME = "loadtester";
const DB_USER = "lt_admin";

export class DataStack extends Stack {
  readonly db: rds.DatabaseInstance;
  readonly dbConnection: DbConnection;
  /** discovery/ and runs/ (scripts, shard summaries). Private; k6 tasks use presigned URLs. */
  readonly dataBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const { vpc, rdsSg, lambdaSg } = props.network;

    this.db = new rds.DatabaseInstance(this, "Postgres", {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [rdsSg],
      publiclyAccessible: false,
      multiAz: false,
      databaseName: DB_NAME,
      credentials: rds.Credentials.fromGeneratedSecret(DB_USER),
      allocatedStorage: 20,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      backupRetention: Duration.days(1),
      deleteAutomatedBackups: true,
      // `cdk destroy` should leave nothing billing. Take a manual snapshot first if the data matters.
      deletionProtection: false,
      removalPolicy: RemovalPolicy.DESTROY,
      autoMinorVersionUpgrade: true,
    });

    this.dbConnection = {
      host: this.db.dbInstanceEndpointAddress,
      port: this.db.dbInstanceEndpointPort,
      name: DB_NAME,
      user: DB_USER,
      password: this.db.secret!.secretValueFromJson("password").unsafeUnwrap(),
    };

    this.dataBucket = new s3.Bucket(this, "DataBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [
        { prefix: "runs/", expiration: Duration.days(30) },
        { prefix: "discovery/", expiration: Duration.days(30) },
        { abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // Schema migrations run on deploy, and only when the migration list changes.
    const migrateFn = new LtFunction(this, "MigrateFn", {
      entry: "engine/migrate.ts",
      description: "Applies pending DB migrations (CloudFormation custom resource)",
      timeout: Duration.minutes(2),
      vpc: { vpc, securityGroup: lambdaSg, db: this.dbConnection },
    });
    const provider = new cr.Provider(this, "MigrateProvider", { onEventHandler: migrateFn });
    const migrations = new CustomResource(this, "Migrations", {
      serviceToken: provider.serviceToken,
      properties: {
        hash: createHash("sha256")
          .update(JSON.stringify(MIGRATIONS))
          .digest("hex")
          .slice(0, 16),
      },
    });
    migrations.node.addDependency(this.db);

    new CfnOutput(this, "MigrationsApplied", { value: migrations.getAttString("Applied") });
    new CfnOutput(this, "DataBucketName", { value: this.dataBucket.bucketName });
  }
}
