import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import * as tasks from "aws-cdk-lib/aws-stepfunctions-tasks";
import { SecretValue } from "aws-cdk-lib";
import { CAPS } from "@lt/shared/plan";
import { runTimeoutSec } from "@lt/shared/contracts";
import type { Construct } from "constructs";
import path from "node:path";
import type { DataStack } from "./data-stack";
import { LtFunction, REPO_ROOT } from "./lambda";
import type { NetworkStack } from "./network-stack";

export interface EngineStackProps extends StackProps {
  network: NetworkStack;
  data: DataStack;
  geminiSecretName?: string;
  geminiModel?: string;
}

export class EngineStack extends Stack {
  readonly runStateMachine: sfn.StateMachine;
  readonly planningStateMachine: sfn.StateMachine;
  readonly engineFn: LtFunction;
  readonly aiFn: LtFunction;
  readonly functions: lambda.IFunction[];
  readonly cluster: ecs.Cluster;
  readonly taskDefinition: ecs.FargateTaskDefinition;

  constructor(scope: Construct, id: string, props: EngineStackProps) {
    super(scope, id, props);
    const { network, data } = props;
    const bucket = data.dataBucket;
    const vpc = { vpc: network.vpc, securityGroup: network.lambdaSg, db: data.dbConnection };
    const DATA_BUCKET = bucket.bucketName;

    const aiEnv: Record<string, string> = {};
    if (props.geminiSecretName) {
      aiEnv.GEMINI_API_KEY = SecretValue.secretsManager(props.geminiSecretName).unsafeUnwrap();
    }
    if (props.geminiModel) aiEnv.GEMINI_MODEL = props.geminiModel;

    // ---- Lambdas: lt-engine (in VPC, talks to RDS) and lt-ai (no VPC, no DB) ----
    const engineFn = this.engineFn = new LtFunction(this, "EngineFn", {
      entry: "engine/engine.ts",
      description: "Engine steps: render-script, merge-run, mark-complete, cleanup, save-plan, mark-plan-failed",
      timeout: Duration.seconds(60),
      memorySize: 512,
      environment: { DATA_BUCKET },
      vpc,
    });
    bucket.grantReadWrite(engineFn, "runs/*");
    const aiFn = this.aiFn = new LtFunction(this, "AiFn", {
      entry: "ai/ai.ts",
      description: "AI steps: discovery, planner, reporter",
      timeout: Duration.seconds(120),
      memorySize: 512,
      environment: { DATA_BUCKET, ...aiEnv },
    });
    bucket.grantPut(aiFn, "discovery/*");
    bucket.grantRead(aiFn, "discovery/*");

    this.functions = [engineFn, aiFn];

    // ---- ECS ----
    const cluster = this.cluster = new ecs.Cluster(this, "Cluster", { clusterName: "lt-k6", vpc: network.vpc, containerInsightsV2: ecs.ContainerInsights.DISABLED });
    const taskDef = this.taskDefinition = new ecs.FargateTaskDefinition(this, "K6Task", {
      family: "lt-k6-runner",
      cpu: 1024,
      memoryLimitMiB: 2048,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    const k6Logs = new logs.LogGroup(this, "K6Logs", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // CDK builds this image and pushes it to the bootstrap ECR repo at deploy time. It replaces
    // a hand-managed ECR repository. The task role gets no policies: the runner uses presigned URLs.
    taskDef.addContainer("k6", {
      image: ecs.ContainerImage.fromAsset(path.join(REPO_ROOT, "runner"), { platform: Platform.LINUX_ARM64 }),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "k6", logGroup: k6Logs }),
    });

    // Every step Lambda gets { step, input: <whole state> }.
    const step = (name: string) => sfn.TaskInput.fromObject({ step: name, input: sfn.JsonPath.entirePayload });

    // ---- run state machine ----
    const failed = new sfn.Fail(this, "RunFailed");
    const cleanup = new tasks.LambdaInvoke(this, "Cleanup", {
      lambdaFunction: engineFn,
      payloadResponseOnly: true,
      payload: sfn.TaskInput.fromObject({
        step: "cleanup",
        input: { "runId.$": "$.runId", "error.$": "$.error" },
      }),
      resultPath: sfn.JsonPath.DISCARD,
    }).next(failed);
    const toCleanup = { resultPath: "$.error" };

    const render = new tasks.LambdaInvoke(this, "RenderScript", {
      lambdaFunction: engineFn,
      payloadResponseOnly: true,
      payload: step("render-script"),
      resultPath: "$.render",
    }).addCatch(cleanup, { errors: ["States.ALL"], ...toCleanup });

    const runShard = new tasks.EcsRunTask(this, "RunK6", {
      integrationPattern: sfn.IntegrationPattern.RUN_JOB,
      cluster,
      taskDefinition: taskDef,
      launchTarget: new tasks.EcsFargateLaunchTarget({ platformVersion: ecs.FargatePlatformVersion.LATEST }),
      assignPublicIp: true,
      subnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroups: [network.k6Sg],
      containerOverrides: [
        {
          containerDefinition: taskDef.defaultContainer!,
          environment: [
            { name: "LT_SCRIPT_URL", value: sfn.JsonPath.stringAt("$.shard.scriptUrl") },
            { name: "LT_SUMMARY_URL", value: sfn.JsonPath.stringAt("$.shard.summaryUrl") },
            { name: "LT_SHARD", value: sfn.JsonPath.format("{}", sfn.JsonPath.stringAt("$.shard.index")) },
          ],
        },
      ],
      taskTimeout: sfn.Timeout.at("$.timeoutSec"),
      resultPath: sfn.JsonPath.DISCARD,
    });
    // Only retry when the task never started; never re-run a task that ran.
    runShard.addRetry({ errors: ["ECS.AmazonECSException"], maxAttempts: 2, interval: Duration.seconds(5), backoffRate: 2 });

    const shards = new sfn.Map(this, "Shards", {
      itemsPath: "$.render.shards",
      itemSelector: {
        "shard.$": "$$.Map.Item.Value",
        "timeoutSec.$": "$.render.timeoutSec",
      },
      maxConcurrency: 4,
      resultPath: sfn.JsonPath.DISCARD,
    });
    shards.itemProcessor(runShard);
    shards.addCatch(cleanup, { errors: ["States.ALL"], ...toCleanup });

    const merge = new tasks.LambdaInvoke(this, "MergeRun", {
      lambdaFunction: engineFn,
      payloadResponseOnly: true,
      payload: step("merge-run"),
      resultPath: "$.merge",
    }).addCatch(cleanup, { errors: ["States.ALL"], ...toCleanup });

    const complete = new tasks.LambdaInvoke(this, "MarkComplete", {
      lambdaFunction: engineFn,
      payloadResponseOnly: true,
      payload: step("mark-complete"),
      resultPath: sfn.JsonPath.DISCARD,
    }).addCatch(cleanup, { errors: ["States.ALL"], ...toCleanup });

    const noReport = new sfn.Pass(this, "NoReport", {
      parameters: { "error.$": "$.reportError" },
      resultPath: "$.report",
    }).next(complete);
    const report = new tasks.LambdaInvoke(this, "Reporter", {
      lambdaFunction: aiFn,
      payloadResponseOnly: true,
      payload: step("reporter"),
      resultPath: "$.report",
    }).addCatch(noReport, { errors: ["States.ALL"], resultPath: "$.reportError" });
    // Gemini overloads and timeouts both surface as LlmError; retry them like the Planner does.
    // Worst case is 3 calls of up to 50 s plus 15 s of waits, inside the 300 s merge/report budget.
    report.addRetry({ errors: ["LlmError"], maxAttempts: 2, interval: Duration.seconds(5), backoffRate: 2 });

    const runDef = render.next(shards).next(merge).next(report).next(complete).next(new sfn.Succeed(this, "RunSucceeded"));
    // max plan + 600 s of slack + 300 s for merge/report.
    const runTimeout = runTimeoutSec(CAPS.maxDurationSec) + 300;
    this.runStateMachine = new sfn.StateMachine(this, "RunStateMachine", {
      definitionBody: sfn.DefinitionBody.fromChainable(runDef),
      stateMachineType: sfn.StateMachineType.STANDARD,
      timeout: Duration.seconds(runTimeout),
    });

    // ---- planning state machine ----
    const planFailed = new sfn.Fail(this, "PlanningFailed");
    const markPlanFailed = new tasks.LambdaInvoke(this, "MarkPlanFailed", {
      lambdaFunction: engineFn,
      payloadResponseOnly: true,
      payload: sfn.TaskInput.fromObject({
        step: "mark-plan-failed",
        input: { "testId.$": "$.testId", "error.$": "$.error" },
      }),
      resultPath: sfn.JsonPath.DISCARD,
    }).next(planFailed);

    const discover = new tasks.LambdaInvoke(this, "Discovery", {
      lambdaFunction: aiFn,
      payloadResponseOnly: true,
      payload: step("discovery"),
      resultPath: "$.discovery",
    }).addCatch(markPlanFailed, { errors: ["States.ALL"], ...toCleanup });
    const plan = new tasks.LambdaInvoke(this, "Planner", {
      lambdaFunction: aiFn,
      payloadResponseOnly: true,
      payload: step("planner"),
      resultPath: "$.planner",
    });
    plan.addRetry({ errors: ["LlmError"], maxAttempts: 2, interval: Duration.seconds(5), backoffRate: 2 });
    plan.addCatch(markPlanFailed, { errors: ["States.ALL"], ...toCleanup });
    const save = new tasks.LambdaInvoke(this, "SavePlan", {
      lambdaFunction: engineFn,
      payloadResponseOnly: true,
      payload: step("save-plan"),
      resultPath: sfn.JsonPath.DISCARD,
    }).addCatch(markPlanFailed, { errors: ["States.ALL"], ...toCleanup });

    this.planningStateMachine = new sfn.StateMachine(this, "PlanningStateMachine", {
      definitionBody: sfn.DefinitionBody.fromChainable(discover.next(plan).next(save).next(new sfn.Succeed(this, "PlanningSucceeded"))),
      stateMachineType: sfn.StateMachineType.STANDARD,
      timeout: Duration.minutes(5),
    });

    // ---- EventBridge backstops: a timed-out/aborted execution never reaches its Catch ----
    const backstop = (idn: string, sm: sfn.StateMachine, stepName: string, key: "runId" | "testId") => {
      new events.Rule(this, idn, {
        eventPattern: {
          source: ["aws.states"],
          detailType: ["Step Functions Execution Status Change"],
          detail: { status: ["FAILED", "TIMED_OUT", "ABORTED"], stateMachineArn: [sm.stateMachineArn] },
        },
        targets: [
          new targets.LambdaFunction(engineFn, {
            retryAttempts: 2,
            event: events.RuleTargetInput.fromObject({
              step: stepName,
              input: {
                [key]: events.EventField.fromPath("$.detail.name"),
                error: {
                  Error: events.EventField.fromPath("$.detail.status"),
                  Cause: "Step Functions execution ended without completing",
                },
              },
            }),
          }),
        ],
      });
    };
    backstop("RunBackstop", this.runStateMachine, "cleanup", "runId");
    backstop("PlanningBackstop", this.planningStateMachine, "mark-plan-failed", "testId");

    new CfnOutput(this, "RunStateMachineArn", { value: this.runStateMachine.stateMachineArn });
    new CfnOutput(this, "PlanningStateMachineArn", { value: this.planningStateMachine.stateMachineArn });
  }
}
