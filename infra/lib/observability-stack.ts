import { Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as cw from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import type { Construct } from "constructs";
import type { ApiStack } from "./api-stack";
import type { DataStack } from "./data-stack";
import type { EngineStack } from "./engine-stack";

export interface ObservabilityStackProps extends StackProps {
  data: DataStack;
  engine: EngineStack;
  api: ApiStack;
  alertEmail: string;
}

export class ObservabilityStack extends Stack {
  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);
    const { data, engine, api } = props;

    const topic = new sns.Topic(this, "Alerts");
    if (props.alertEmail) topic.addSubscription(new subs.EmailSubscription(props.alertEmail));
    const action = new cwActions.SnsAction(topic);

    const five = Duration.minutes(5);
    const runSm = engine.runStateMachine;
    const planSm = engine.planningStateMachine;
    const smMetrics = (sm: typeof runSm, label: string) => [
      sm.metricStarted({ label: `${label} started`, period: five }),
      sm.metricSucceeded({ label: `${label} succeeded`, period: five }),
      sm.metricFailed({ label: `${label} failed`, period: five }),
      sm.metricTimedOut({ label: `${label} timed out`, period: five }),
    ];
    const fns = [...engine.functions, ...api.functions];
    const db = data.db;

    const dashboard = new cw.Dashboard(this, "Dashboard", { dashboardName: "LoadTester" });
    dashboard.addWidgets(
      new cw.GraphWidget({ title: "Run executions", left: smMetrics(runSm, "run"), width: 12 }),
      new cw.GraphWidget({ title: "Planning executions", left: smMetrics(planSm, "planning"), width: 12 }),
      new cw.GraphWidget({
        title: "Lambda errors",
        left: fns.map((f) => f.metricErrors({ label: f.node.id, period: five })),
        width: 12,
      }),
      new cw.GraphWidget({
        title: "Lambda p95 duration",
        left: fns.map((f) => f.metricDuration({ label: f.node.id, statistic: "p95", period: five })),
        width: 12,
      }),
      new cw.GraphWidget({ title: "RDS CPU %", left: [db.metricCPUUtilization({ period: five })], width: 6 }),
      new cw.GraphWidget({ title: "RDS connections", left: [db.metricDatabaseConnections({ period: five })], width: 6 }),
      new cw.GraphWidget({ title: "RDS free storage", left: [db.metricFreeStorageSpace({ period: five })], width: 6 }),
      new cw.GraphWidget({ title: "RDS freeable memory", left: [db.metricFreeableMemory({ period: five })], width: 6 }),
    );

    const alarm = (idn: string, metric: cw.IMetric, threshold: number, op: cw.ComparisonOperator, periods = 1, desc?: string) => {
      const a = new cw.Alarm(this, idn, {
        metric,
        threshold,
        comparisonOperator: op,
        evaluationPeriods: periods,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
        alarmDescription: desc,
      });
      a.addAlarmAction(action);
    };
    const GTE = cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD;
    alarm("RunFailedAlarm", runSm.metricFailed({ statistic: "Sum", period: five }), 1, GTE, 1, "Run state machine execution failed");
    alarm("PlanningFailedAlarm", planSm.metricFailed({ statistic: "Sum", period: five }), 1, GTE, 1, "Planning state machine execution failed");
    // One account/region-wide alarm instead of one per function.
    alarm(
      "LambdaErrorsAlarm",
      new cw.Metric({ namespace: "AWS/Lambda", metricName: "Errors", statistic: "Sum", period: five }),
      1, GTE, 1, "Any Lambda error in this account/region",
    );
    alarm(
      "RdsFreeStorageAlarm",
      db.metricFreeStorageSpace({ statistic: "Minimum", period: five }),
      2 * 1024 * 1024 * 1024, cw.ComparisonOperator.LESS_THAN_THRESHOLD, 1, "RDS free storage below 2 GiB",
    );
    alarm(
      "RdsCpuAlarm",
      db.metricCPUUtilization({ statistic: "Average", period: five }),
      80, cw.ComparisonOperator.GREATER_THAN_THRESHOLD, 3, "RDS CPU above 80% for 15 minutes",
    );
  }
}
