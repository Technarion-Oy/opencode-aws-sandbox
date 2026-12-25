import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import type * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface ScheduledClusterFunctionProps {
  /** Absolute path of the Lambda's TypeScript file. */
  entry: string;
  cluster: ecs.ICluster;
  schedule: events.Schedule;
  environment?: Record<string, string>;
  timeout?: Duration;
  /** Extra actions on the cluster's tasks, besides describing them. */
  taskActions?: string[];
}

/** Small scheduled Lambda that may list and describe tasks of one ECS cluster. */
export class ScheduledClusterFunction extends Construct {
  readonly handler: NodejsFunction;

  constructor(scope: Construct, id: string, props: ScheduledClusterFunctionProps) {
    super(scope, id);
    const { cluster } = props;

    this.handler = new NodejsFunction(this, 'Function', {
      entry: props.entry,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 128,
      timeout: props.timeout ?? Duration.seconds(15),
      environment: { CLUSTER_ARN: cluster.clusterArn, ...props.environment },
      logGroup: new logs.LogGroup(this, 'Logs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });

    const onCluster = { ArnEquals: { 'ecs:cluster': cluster.clusterArn } };
    // ListTasks has no task-level resource type, so the condition does the scoping.
    this.handler.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['ecs:ListTasks'], resources: ['*'], conditions: onCluster }),
    );
    this.handler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:DescribeTasks', ...(props.taskActions ?? [])],
        resources: [Stack.of(this).formatArn({ service: 'ecs', resource: 'task', resourceName: `${cluster.clusterName}/*` })],
        conditions: onCluster,
      }),
    );

    new events.Rule(this, 'Schedule', {
      schedule: props.schedule,
      targets: [new targets.LambdaFunction(this.handler)],
    });
  }
}
