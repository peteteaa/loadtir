import { Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import type { Construct } from "constructs";

/**
 * Two AZs, public + private-isolated subnets, no NAT. The S3 gateway endpoint (free) is the
 * isolated subnets' only way out, so in-VPC Lambdas can reach RDS and S3 and nothing else.
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  /** In-VPC Lambdas. */
  readonly lambdaSg: ec2.SecurityGroup;
  /** RDS. */
  readonly rdsSg: ec2.SecurityGroup;
  /** k6 Fargate tasks: public subnet with a public IP, no inbound. */
  readonly k6Sg: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, "Vpc", {
      ipAddresses: ec2.IpAddresses.cidr("10.40.0.0/16"),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        // Fargate tasks ask for a public IP explicitly; nothing else gets one by default.
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
        { name: "data", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      gatewayEndpoints: {
        S3: {
          service: ec2.GatewayVpcEndpointAwsService.S3,
          subnets: [{ subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
        },
      },
    });

    this.rdsSg = new ec2.SecurityGroup(this, "RdsSg", {
      vpc: this.vpc,
      description: "Postgres: inbound 5432 from lambda-sg only",
      allowAllOutbound: false,
    });
    this.lambdaSg = new ec2.SecurityGroup(this, "LambdaSg", {
      vpc: this.vpc,
      description: "In-VPC Lambdas: out to Postgres and S3 only",
      allowAllOutbound: false,
    });
    this.rdsSg.addIngressRule(this.lambdaSg, ec2.Port.tcp(5432), "from in-VPC Lambdas");
    this.lambdaSg.addEgressRule(this.rdsSg, ec2.Port.tcp(5432), "to Postgres");
    // The isolated subnets have no internet route, so 443 only reaches S3 through the gateway
    // endpoint. (A prefix-list rule would be tighter but needs an account lookup at synth.)
    this.lambdaSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "S3 via gateway endpoint");

    this.k6Sg = new ec2.SecurityGroup(this, "K6Sg", {
      vpc: this.vpc,
      description: "k6 load generators: no inbound, outbound to targets and S3",
      allowAllOutbound: true,
    });
  }
}
