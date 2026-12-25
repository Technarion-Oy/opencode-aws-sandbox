import { fileURLToPath } from 'node:url';
import { Annotations, CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import type * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import type { SandboxConfig } from '../../../config/sandbox.config';
import { bedrockPolicyStatements } from '../constructs/bedrock-policy';
import { LongRunningAlert } from '../constructs/long-running-alert';
import { ScheduledClusterFunction } from '../constructs/scheduled-cluster-function';
import { WorkflowTaskDef } from '../constructs/workflow-task-def';
import { DOCKER_WORKFLOWS_PREFIX } from '../naming';
import type { FoundationStack } from './foundation-stack';

export interface SandboxStackProps extends StackProps {
  config: SandboxConfig;
  foundation: FoundationStack;
  dockerWorkflowProject: codebuild.IProject;
}

export class SandboxStack extends Stack {
  constructor(scope: Construct, id: string, props: SandboxStackProps) {
    super(scope, id, props);
    const { config, foundation, dockerWorkflowProject } = props;

    const cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: `${config.projectName}-cluster`,
      vpc: foundation.vpc,
      enableFargateCapacityProviders: true,
      containerInsightsV2: ecs.ContainerInsights.DISABLED,
    });

    // CDK grants this role the secret and log permissions the task definitions need.
    const ecsTasks = new iam.ServicePrincipal('ecs-tasks.amazonaws.com');
    const executionRole = new iam.Role(this, 'ExecutionRole', { assumedBy: ecsTasks });
    const taskRole = new iam.Role(this, 'TaskRole', { assumedBy: ecsTasks });
    this.grantSandboxPermissions(taskRole, props);

    const taskDefinitionArns: Record<string, string> = {};
    for (const workflow of config.workflows) {
      const { taskDefinition } = new WorkflowTaskDef(this, `Workflow-${workflow.name}`, {
        config,
        workflow,
        executionRole,
        taskRole,
        githubSecret: foundation.githubSecret,
        logGroup: foundation.sandboxLogGroup,
        stagingBucketName: foundation.stagingBucket.bucketName,
        dockerWorkflowProjectName: dockerWorkflowProject.projectName,
      });
      taskDefinitionArns[workflow.name] = taskDefinition.taskDefinitionArn;
    }

    const alert = new LongRunningAlert(this, 'LongRunningAlert', { config, cluster });

    if (config.autoShutdownCronUtc) {
      new ScheduledClusterFunction(this, 'NightlyShutdown', {
        entry: fileURLToPath(new URL('../lambdas/nightly-shutdown.ts', import.meta.url)),
        cluster,
        schedule: events.Schedule.expression(`cron(${config.autoShutdownCronUtc})`),
        timeout: Duration.seconds(60),
        taskActions: ['ecs:StopTask'],
      });
    }

    if (!config.alertEmail) {
      Annotations.of(this).addWarningV2(
        'opencode-sandbox:noAlertEmail',
        'ALERT_EMAIL is not set: nobody receives long-running alerts, and no budget alert is created.',
      );
    }
    if (config.monthlyBudgetUsd && config.alertEmail) {
      const subscribers = [{ subscriptionType: 'EMAIL', address: config.alertEmail }];
      new budgets.CfnBudget(this, 'MonthlyBudget', {
        budget: {
          budgetType: 'COST',
          timeUnit: 'MONTHLY',
          budgetLimit: { amount: config.monthlyBudgetUsd, unit: 'USD' },
        },
        notificationsWithSubscribers: [80, 100].map((threshold) => ({
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold,
            thresholdType: 'PERCENTAGE',
          },
          subscribers,
        })),
      });
    }

    // Everything start-sandbox.sh and stop-sandbox.sh need, in one stack.
    new CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new CfnOutput(this, 'PublicSubnetIds', {
      value: foundation.vpc.publicSubnets.map((subnet) => subnet.subnetId).join(','),
    });
    new CfnOutput(this, 'SecurityGroupId', { value: foundation.securityGroup.securityGroupId });
    new CfnOutput(this, 'LogGroupName', { value: foundation.sandboxLogGroup.logGroupName });
    new CfnOutput(this, 'TaskDefinitionArns', { value: this.toJsonString(taskDefinitionArns) });
    new CfnOutput(this, 'AlertTopicArn', { value: alert.topic.topicArn });
  }

  /** What code inside the sandbox can do. Keep this list short. */
  private grantSandboxPermissions(role: iam.Role, props: SandboxStackProps): void {
    const { config, foundation, dockerWorkflowProject } = props;
    const statements = [
      ...bedrockPolicyStatements(config.bedrockModelArns),
      new iam.PolicyStatement({
        sid: 'DockerBuildUpload',
        actions: ['s3:PutObject', 's3:GetObject'],
        resources: [foundation.stagingBucket.arnForObjects(`${DOCKER_WORKFLOWS_PREFIX}/*`)],
      }),
      new iam.PolicyStatement({
        sid: 'DockerBuildRun',
        actions: ['codebuild:StartBuild', 'codebuild:BatchGetBuilds', 'codebuild:StopBuild'],
        resources: [dockerWorkflowProject.projectArn],
      }),
      new iam.PolicyStatement({
        sid: 'DockerBuildLogs',
        actions: ['logs:GetLogEvents', 'logs:FilterLogEvents'],
        // The log group ARN already ends in ":*", which covers its streams.
        resources: [foundation.dockerWorkflowsLogGroup.logGroupArn],
      }),
      new iam.PolicyStatement({
        sid: 'EcsExec',
        actions: [
          'ssmmessages:CreateControlChannel',
          'ssmmessages:CreateDataChannel',
          'ssmmessages:OpenControlChannel',
          'ssmmessages:OpenDataChannel',
        ],
        resources: ['*'],
      }),
    ];
    for (const statement of statements) role.addToPolicy(statement);
  }
}
