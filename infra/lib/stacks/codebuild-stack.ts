import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import type * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import type { SandboxConfig } from '../../../config/sandbox.config';
import { dockerWorkflowBuildSpec, imageBakerBuildSpec } from '../buildspecs';
import { DOCKER_WORKFLOWS_PREFIX, ghcrSecretName, IMAGE_BAKER_PREFIX } from '../naming';
import type { FoundationStack } from './foundation-stack';

export interface CodeBuildStackProps extends StackProps {
  config: SandboxConfig;
  configHash: string;
  foundation: FoundationStack;
}

export class CodeBuildStack extends Stack {
  readonly imageBakerProject: codebuild.Project;
  readonly dockerWorkflowProject: codebuild.Project;

  constructor(scope: Construct, id: string, props: CodeBuildStackProps) {
    super(scope, id, props);
    const { config, foundation } = props;

    const project = (
      projectId: string,
      options: {
        name: string;
        prefix: string;
        logGroup: logs.ILogGroup;
        buildSpec: Record<string, unknown>;
        variables: Record<string, string>;
      },
    ): codebuild.Project => {
      const result = new codebuild.Project(this, projectId, {
        projectName: `${config.projectName}-${options.name}`,
        // Every start call overrides this location with the uploaded bundle.
        source: codebuild.Source.s3({
          bucket: foundation.stagingBucket,
          path: `${options.prefix}/placeholder/source.zip`,
        }),
        buildSpec: codebuild.BuildSpec.fromObject(options.buildSpec),
        environment: {
          buildImage:
            config.cpuArchitecture === 'ARM64'
              ? codebuild.LinuxArmBuildImage.AMAZON_LINUX_2_STANDARD_3_0
              : codebuild.LinuxBuildImage.STANDARD_7_0,
          computeType: codebuild.ComputeType.MEDIUM,
          privileged: true,
        },
        environmentVariables: Object.fromEntries(
          Object.entries({ GITHUB_SECRET_ID: ghcrSecretName(config), DOCKER_BUILDKIT: '1', ...options.variables }).map(
            ([key, value]) => [key, { value }],
          ),
        ),
        timeout: Duration.hours(1),
        grantReportGroupPermissions: false,
        logging: { cloudWatch: { logGroup: options.logGroup } },
      });
      foundation.stagingBucket.grantRead(result, `${options.prefix}/*`);
      foundation.ghcrSecret.grantRead(result);
      options.logGroup.grantWrite(result);
      return result;
    };

    this.imageBakerProject = project('ImageBakerProject', {
      name: 'image-baker',
      prefix: IMAGE_BAKER_PREFIX,
      logGroup: foundation.imageBakerLogGroup,
      buildSpec: imageBakerBuildSpec(config),
      variables: {
        IMAGE_TAG: 'manual',
        NO_CACHE: 'false',
        SOURCE_REPOSITORY_URL: `https://github.com/${config.githubOwner}/${config.githubRepo}`,
      },
    });
    this.imageBakerProject.enableBatchBuilds();

    this.dockerWorkflowProject = project('DockerWorkflowProject', {
      name: 'docker-workflows',
      prefix: DOCKER_WORKFLOWS_PREFIX,
      logGroup: foundation.dockerWorkflowsLogGroup,
      buildSpec: dockerWorkflowBuildSpec(),
      variables: {
        DOCKERFILE_PATH: 'Dockerfile',
        IMAGE_TAG: 'sandbox-build:local',
        PUSH_IMAGE: 'false',
        BUILD_ARGS: '[]',
        BUILD_TARGET: '',
        TEST_COMMAND: '',
      },
    });

    new CfnOutput(this, 'ImageBakerProjectName', { value: this.imageBakerProject.projectName });
    new CfnOutput(this, 'DockerWorkflowProjectName', { value: this.dockerWorkflowProject.projectName });
    new CfnOutput(this, 'ConfigHash', { value: props.configHash });
  }
}
