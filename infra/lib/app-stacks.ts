import type { App } from 'aws-cdk-lib';
import { Tags } from 'aws-cdk-lib';
import type { SandboxConfig } from '../../config/sandbox.config';
import { stackName, validateConfig } from './naming';
import { CodeBuildStack } from './stacks/codebuild-stack';
import { FoundationStack } from './stacks/foundation-stack';
import { SandboxStack } from './stacks/sandbox-stack';

export function createStacks(app: App, config: SandboxConfig, configHash = 'unknown') {
  validateConfig(config);
  // No account here: it keeps the VPC from needing an AWS lookup, so synth works without credentials.
  const env = { region: config.awsRegion };

  const foundation = new FoundationStack(app, 'FoundationStack', {
    env,
    config,
    stackName: stackName(config, 'foundation'),
  });
  const codebuild = new CodeBuildStack(app, 'CodeBuildStack', {
    env,
    config,
    configHash,
    foundation,
    stackName: stackName(config, 'codebuild'),
  });
  const sandbox = new SandboxStack(app, 'SandboxStack', {
    env,
    config,
    foundation,
    dockerWorkflowProject: codebuild.dockerWorkflowProject,
    stackName: stackName(config, 'sandbox'),
  });
  Tags.of(app).add('Project', config.projectName);
  return { foundation, codebuild, sandbox };
}
