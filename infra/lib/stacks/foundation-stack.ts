import { CfnOutput, Duration, RemovalPolicy, SecretValue, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import type { SandboxConfig } from '../../../config/sandbox.config';
import { ghcrSecretName, sandboxTokenSecretName } from '../naming';

export interface FoundationStackProps extends StackProps {
  config: SandboxConfig;
}

export class FoundationStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly securityGroup: ec2.SecurityGroup;
  readonly ghcrSecret: secretsmanager.Secret;
  readonly sandboxTokenSecret: secretsmanager.Secret;
  readonly stagingBucket: s3.Bucket;
  readonly sandboxLogGroup: logs.LogGroup;
  readonly imageBakerLogGroup: logs.LogGroup;
  readonly dockerWorkflowsLogGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: FoundationStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
      restrictDefaultSecurityGroup: false, // Unused, and restricting it would add a custom-resource Lambda.
    });

    this.securityGroup = new ec2.SecurityGroup(this, 'SandboxSecurityGroup', {
      vpc: this.vpc,
      description: 'OpenCode sandbox: no inbound, all outbound',
      allowAllOutbound: true,
    });

    // Two secrets, so that sandboxes hold a token for chosen repositories only: ghcr.io needs a
    // classic PAT, which cannot be limited like that.
    //
    // Only the placeholders ever pass through CDK. CloudFormation leaves the value alone after
    // `put-secret-value`, unless these placeholders are edited.
    this.ghcrSecret = new secretsmanager.Secret(this, 'GitHubCredentials', {
      secretName: ghcrSecretName(config),
      description: 'ghcr.io images: GitHub username + classic PAT with write:packages only. Populate manually.',
      secretObjectValue: {
        username: SecretValue.unsafePlainText('PLACEHOLDER_GITHUB_USERNAME'),
        password: SecretValue.unsafePlainText('PLACEHOLDER_REPLACE_ME'),
      },
    });
    this.sandboxTokenSecret = new secretsmanager.Secret(this, 'SandboxGitHubToken', {
      secretName: sandboxTokenSecretName(config),
      description: 'GH_TOKEN in sandboxes: fine-grained PAT for selected repositories. Populate manually.',
      secretStringValue: SecretValue.unsafePlainText('PLACEHOLDER_REPLACE_ME'),
    });

    this.stagingBucket = new s3.Bucket(this, 'StagingBucket', {
      // Predictable, so create-gha-iam-user.sh can scope its policy before the first deployment.
      bucketName: `${config.projectName}-staging-${this.account}-${this.region}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ expiration: Duration.days(1), abortIncompleteMultipartUploadAfter: Duration.days(1) }],
    });

    const logGroup = (logId: string, logGroupName: string) =>
      new logs.LogGroup(this, logId, {
        logGroupName,
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: RemovalPolicy.DESTROY,
      });
    this.sandboxLogGroup = logGroup('SandboxLogs', `/ecs/${config.projectName}/sandbox`);
    this.imageBakerLogGroup = logGroup('ImageBakerLogs', `/codebuild/${config.projectName}/image-baker`);
    this.dockerWorkflowsLogGroup = logGroup(
      'DockerWorkflowsLogs',
      `/codebuild/${config.projectName}/docker-workflows`,
    );

    new CfnOutput(this, 'StagingBucketName', { value: this.stagingBucket.bucketName });
    new CfnOutput(this, 'GhcrSecretName', { value: ghcrSecretName(config) });
    new CfnOutput(this, 'SandboxTokenSecretName', { value: sandboxTokenSecretName(config) });
  }
}
