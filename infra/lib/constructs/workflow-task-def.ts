import * as ecs from 'aws-cdk-lib/aws-ecs';
import type * as iam from 'aws-cdk-lib/aws-iam';
import type * as logs from 'aws-cdk-lib/aws-logs';
import type * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import type { SandboxConfig, WorkflowConfig } from '../../../config/sandbox.config';
import { CONTAINER_NAME, defaultTunnelName, imageRepository } from '../naming';

export interface WorkflowTaskDefProps {
  config: SandboxConfig;
  workflow: WorkflowConfig;
  executionRole: iam.IRole;
  taskRole: iam.IRole;
  /** Used by ECS to pull the image; not visible in the container. */
  ghcrSecret: secretsmanager.ISecret;
  sandboxTokenSecret: secretsmanager.ISecret;
  logGroup: logs.ILogGroup;
  stagingBucketName: string;
  dockerWorkflowProjectName: string;
}

/** Stateless Fargate task definition for one workflow. */
export class WorkflowTaskDef extends Construct {
  readonly taskDefinition: ecs.FargateTaskDefinition;

  constructor(scope: Construct, id: string, props: WorkflowTaskDefProps) {
    super(scope, id);
    const { config, workflow } = props;

    this.taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      family: `${config.projectName}-${workflow.name}`,
      cpu: workflow.cpu,
      memoryLimitMiB: workflow.memoryLimitMiB,
      ephemeralStorageGiB: workflow.ephemeralStorageGiB,
      runtimePlatform: {
        cpuArchitecture: config.cpuArchitecture === 'ARM64' ? ecs.CpuArchitecture.ARM64 : ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      executionRole: props.executionRole,
      taskRole: props.taskRole,
    });

    this.taskDefinition.addContainer(CONTAINER_NAME, {
      image: ecs.ContainerImage.fromRegistry(
        `${imageRepository(config, workflow.name)}:${workflow.imageTag ?? 'latest'}`,
        config.ghcrImagesPrivate ? { credentials: props.ghcrSecret } : {},
      ),
      essential: true,
      // Reaps orphaned processes and forwards SIGTERM to the entrypoint.
      linuxParameters: new ecs.LinuxParameters(this, 'LinuxParameters', { initProcessEnabled: true }),
      logging: ecs.LogDrivers.awsLogs({ logGroup: props.logGroup, streamPrefix: workflow.name }),
      secrets: { GH_TOKEN: ecs.Secret.fromSecretsManager(props.sandboxTokenSecret) },
      environment: {
        AWS_REGION: config.awsRegion,
        AWS_DEFAULT_REGION: config.awsRegion,
        BEDROCK_REGION: config.bedrockRegion,
        OPENCODE_DEFAULT_MODEL: config.defaultModel,
        WORKFLOW_NAME: workflow.name,
        TUNNEL_NAME: defaultTunnelName(config.projectName, workflow.name),
        GITHUB_TOKEN_SECRET_ID: props.sandboxTokenSecret.secretArn,
        DOCKER_BUILD_S3_BUCKET: props.stagingBucketName,
        DOCKER_BUILD_CODEBUILD_PROJECT: props.dockerWorkflowProjectName,
        IDLE_TIMEOUT_MINUTES: String(config.idleTimeoutMinutes),
        IDLE_STARTUP_GRACE_MINUTES: String(config.idleStartupGraceMinutes),
      },
    });
  }
}
