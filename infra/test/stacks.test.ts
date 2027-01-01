import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { type SandboxConfig, sandboxConfig } from '../../config/sandbox.config';
import { createStacks } from '../lib/app-stacks';
import { defaultTunnelName, validateConfig } from '../lib/naming';

const config: SandboxConfig = { ...sandboxConfig, alertEmail: 'alerts@example.com', monthlyBudgetUsd: 50 };
let foundation: Template;
let codebuild: Template;
let sandbox: Template;

type Statement = { Action: string | string[]; Resource: unknown; Condition?: unknown };
const asArray = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

function statements(template: Template, policyPrefix: string): Statement[] {
  return Object.entries(template.findResources('AWS::IAM::Policy'))
    .filter(([id]) => id.startsWith(policyPrefix))
    .flatMap(([, policy]) => policy.Properties.PolicyDocument.Statement as Statement[]);
}
const actions = (list: Statement[]) => list.flatMap((s) => asArray(s.Action)).sort();

beforeAll(() => {
  const stacks = createStacks(new App(), config, 'test-hash');
  foundation = Template.fromStack(stacks.foundation);
  codebuild = Template.fromStack(stacks.codebuild);
  sandbox = Template.fromStack(stacks.sandbox);
});

describe('cost', () => {
  it('has no resources with a fixed cost besides the two secrets', () => {
    const allowedTypes = [foundation, codebuild, sandbox].flatMap((t) =>
      Object.values(t.toJSON().Resources as Record<string, { Type: string }>).map((r) => r.Type),
    );
    for (const type of allowedTypes) {
      expect(type).not.toMatch(/NatGateway|EIP|VPCEndpoint|AWS::EFS|AWS::ECR|LoadBalancer|AWS::ECS::Service|AWS::KMS/);
    }
    foundation.resourceCountIs('AWS::SecretsManager::Secret', 2);
    foundation.resourceCountIs('AWS::EC2::Subnet', 2);
    foundation.allResourcesProperties('AWS::EC2::Subnet', { MapPublicIpOnLaunch: true });
  });

  it('keeps logs for 7 days', () => {
    for (const template of [foundation, sandbox]) {
      template.allResourcesProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
    }
  });
});

describe('FoundationStack', () => {
  it('blocks all inbound traffic and allows outbound', () => {
    foundation.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
    foundation.hasResourceProperties('AWS::EC2::SecurityGroup', {
      SecurityGroupIngress: Match.absent(),
      SecurityGroupEgress: [Match.objectLike({ CidrIp: '0.0.0.0/0', IpProtocol: '-1' })],
    });
  });

  it('creates both secrets with placeholders', () => {
    foundation.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'opencode-sandbox/github-token',
      SecretString: 'PLACEHOLDER_REPLACE_ME',
    });
    foundation.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'opencode-sandbox/github-credentials',
      SecretString: '{"username":"PLACEHOLDER_GITHUB_USERNAME","password":"PLACEHOLDER_REPLACE_ME"}',
    });
  });

  it('encrypts, expires and locks down the staging bucket', () => {
    foundation.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
      },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LifecycleConfiguration: {
        Rules: [
          Match.objectLike({
            ExpirationInDays: 1,
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
            Status: 'Enabled',
          }),
        ],
      },
    });
  });
});

describe('CodeBuildStack', () => {
  const buildSpec = (name: string) => {
    const [project] = Object.values(codebuild.findResources('AWS::CodeBuild::Project', { Properties: { Name: name } }));
    return JSON.parse(project?.Properties.Source.BuildSpec);
  };

  it('builds the base image first and then the workflows', () => {
    const graph = buildSpec('opencode-sandbox-image-baker').batch['build-graph'];
    expect(graph.map((node: Record<string, unknown>) => [node.identifier, node['depend-on']])).toEqual([
      ['build_base', undefined],
      ['build_workflow_wails3', ['build_base']],
      ['build_workflow_python', ['build_base']],
      ['build_workflow_go', ['build_base']],
    ]);
    expect(graph[1].env.variables).toEqual({
      DOCKERFILE_PATH: 'images/workflows/wails3/Dockerfile',
      IMAGE_REPOSITORY: 'ghcr.io/technarion-oy/opencode-wails3',
      BASE_REPOSITORY: 'ghcr.io/technarion-oy/opencode-base',
    });
  });

  it('writes the buildspec version as a number, which batch builds require', () => {
    for (const name of ['opencode-sandbox-image-baker', 'opencode-sandbox-docker-workflows']) {
      expect(buildSpec(name).version).toBe(0.2);
    }
  });

  it('runs both projects privileged, with batch builds only for the baker', () => {
    codebuild.allResourcesProperties('AWS::CodeBuild::Project', { Environment: { PrivilegedMode: true } });
    codebuild.resourcePropertiesCountIs(
      'AWS::CodeBuild::Project',
      { BuildBatchConfig: { ServiceRole: Match.anyValue() } },
      1,
    );
    codebuild.hasOutput('ConfigHash', { Value: 'test-hash' });
  });

  it('cannot read the sandbox token', () => {
    expect(JSON.stringify(codebuild.toJSON())).not.toContain('SandboxGitHubToken');
  });

  it('gives each project only its own S3 prefix', () => {
    expect(JSON.stringify(statements(codebuild, 'DockerWorkflowProject'))).not.toContain('image-baker');
    expect(JSON.stringify(statements(codebuild, 'ImageBakerProject'))).not.toContain('docker-workflows');
  });
});

describe('SandboxStack', () => {
  it('gives the task role exactly the permissions a sandbox needs', () => {
    const taskRole = statements(sandbox, 'TaskRole');
    expect(actions(taskRole)).toEqual(
      [
        'bedrock:GetInferenceProfile',
        'bedrock:InvokeModel',
        'bedrock:InvokeModelWithResponseStream',
        'bedrock:ListFoundationModels',
        'bedrock:ListInferenceProfiles',
        'codebuild:BatchGetBuilds',
        'codebuild:StartBuild',
        'codebuild:StopBuild',
        'logs:FilterLogEvents',
        'logs:GetLogEvents',
        's3:GetObject',
        's3:PutObject',
        'secretsmanager:GetSecretValue',
        'ssmmessages:CreateControlChannel',
        'ssmmessages:CreateDataChannel',
        'ssmmessages:OpenControlChannel',
        'ssmmessages:OpenDataChannel',
      ].sort(),
    );
    const invoke = taskRole.find((s) => asArray(s.Action).includes('bedrock:InvokeModel'));
    expect(asArray(invoke?.Resource).sort()).toEqual([...config.bedrockModelArns].sort());
    const unscoped = taskRole.filter((s) => s.Resource === '*').flatMap((s) => asArray(s.Action));
    expect(unscoped.every((action) => /^(bedrock:List|ssmmessages:)/.test(action))).toBe(true);
    expect(JSON.stringify(taskRole)).not.toMatch(/image-baker|ImageBaker/);
    const secret = taskRole.find((s) => asArray(s.Action).includes('secretsmanager:GetSecretValue'));
    expect(JSON.stringify(secret?.Resource)).toContain('SandboxGitHubToken');
    expect(JSON.stringify(secret?.Resource)).not.toContain('GitHubCredentials');
  });

  it('defines a stateless task per workflow that pulls with the GitHub credential', () => {
    sandbox.resourceCountIs('AWS::ECS::TaskDefinition', 4);
    sandbox.allResourcesProperties('AWS::ECS::TaskDefinition', { Volumes: Match.absent() });
    sandbox.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Family: 'opencode-sandbox-wails3',
      EphemeralStorage: { SizeInGiB: 50 },
      RuntimePlatform: { CpuArchitecture: 'X86_64' },
      ContainerDefinitions: [
        Match.objectLike({
          Name: 'sandbox',
          Image: 'ghcr.io/technarion-oy/opencode-wails3:latest',
          RepositoryCredentials: { CredentialsParameter: Match.anyValue() },
          Secrets: [{ Name: 'GH_TOKEN', ValueFrom: Match.anyValue() }],
          Environment: Match.arrayWith([
            { Name: 'TUNNEL_NAME', Value: 'opencode-sand-wails3' },
            { Name: 'IDLE_TIMEOUT_MINUTES', Value: '30' },
          ]),
        }),
      ],
    });
  });

  it('gives containers the limited token, and the package token only to ECS itself', () => {
    for (const task of Object.values(sandbox.findResources('AWS::ECS::TaskDefinition'))) {
      const { RepositoryCredentials, ...container } = task.Properties.ContainerDefinitions[0];
      expect(JSON.stringify(RepositoryCredentials)).toContain('GitHubCredentials');
      expect(JSON.stringify(container.Secrets)).toContain('SandboxGitHubToken');
      const env = container.Environment.find((e: { Name: string }) => e.Name === 'GITHUB_TOKEN_SECRET_ID');
      expect(JSON.stringify(env?.Value)).toContain('SandboxGitHubToken');
      expect(JSON.stringify(container)).not.toContain('GitHubCredentials');
    }
  });

  it('alerts by email on a 30-minute schedule with minimal permissions', () => {
    sandbox.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'opencode-sandbox-alerts' });
    sandbox.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'alerts@example.com' });
    sandbox.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(30 minutes)' });
    const checker = statements(sandbox, 'LongRunningAlertChecker');
    expect(actions(checker)).toEqual(['ecs:DescribeTasks', 'ecs:ListTasks', 'sns:Publish']);
    expect(checker.filter((s) => s.Resource === '*').every((s) => s.Condition)).toBe(true);
  });

  it('adds the nightly shutdown and the budget', () => {
    sandbox.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'cron(0 22 * * ? *)' });
    // CloudFormation cannot create this type in eu-north-1.
    sandbox.resourceCountIs('AWS::Budgets::Budget', 0);
    const [budget] = Object.values(sandbox.findResources('Custom::MonthlyBudget'));
    const create = JSON.stringify(budget?.Properties.Create);
    for (const text of ['createBudget', 'us-east-1', 'alerts@example.com', 'Threshold\\":80', 'Threshold\\":100']) {
      expect(create).toContain(text);
    }
    expect(actions(statements(sandbox, 'MonthlyBudget'))).toEqual(['budgets:ModifyBudget']);
  });
});

describe('without an alert email', () => {
  it('still deploys, with a warning and no budget', () => {
    const { sandbox: stack } = createStacks(new App(), { ...config, alertEmail: undefined });
    Template.fromStack(stack).resourceCountIs('Custom::MonthlyBudget', 0);
    Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('ALERT_EMAIL is not set'));
  });
});

describe('configuration', () => {
  it('keeps default tunnel names within the VS Code limit', () => {
    expect(defaultTunnelName('opencode-sandbox', 'base')).toBe('opencode-sandbo-base');
    expect(defaultTunnelName('oc', 'base')).toBe('oc-base');
    expect(defaultTunnelName('opencode-sandbox', 'a-very-long-workflow-name').length).toBeLessThanOrEqual(20);
  });

  it('rejects invalid values', () => {
    expect(() => validateConfig({ ...config, workflows: config.workflows.slice(1) })).toThrow('must include "base"');
    expect(() => validateConfig({ ...config, projectName: 'Bad_Name' })).toThrow('projectName');
  });
});
