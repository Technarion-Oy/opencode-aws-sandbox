import type { SandboxConfig, WorkflowConfig } from '../../config/sandbox.config';

/** VS Code rejects tunnel names longer than this. */
export const MAX_TUNNEL_NAME_LENGTH = 20;

/** Container name in every task definition; scripts/start-sandbox.sh relies on it. */
export const CONTAINER_NAME = 'sandbox';

export const IMAGE_BAKER_PREFIX = 'image-baker';
export const DOCKER_WORKFLOWS_PREFIX = 'docker-workflows';

export const stackName = (config: SandboxConfig, suffix: string): string => `${config.projectName}-${suffix}`;

/** Classic PAT with write:packages only, for pulling and pushing ghcr.io images. Never given to sandboxes. */
export const ghcrSecretName = (config: SandboxConfig): string => `${config.projectName}/github-credentials`;

/** Fine-grained PAT for the repositories sandboxes may work on, injected as GH_TOKEN. */
export const sandboxTokenSecretName = (config: SandboxConfig): string => `${config.projectName}/github-token`;

/** Image repository without a tag. Registry paths must be lowercase even if the GitHub owner is not. */
export const imageRepository = (config: SandboxConfig, workflowName: string): string =>
  `ghcr.io/${config.githubOwner.toLowerCase()}/opencode-${workflowName}`;

/** `<project>-<workflow>`, shortening the project part so the workflow stays readable. */
export function defaultTunnelName(projectName: string, workflowName: string): string {
  const suffix = `-${workflowName}`;
  const room = MAX_TUNNEL_NAME_LENGTH - suffix.length;
  if (room < 1) return workflowName.slice(0, MAX_TUNNEL_NAME_LENGTH).replace(/-+$/, '');
  return `${projectName.slice(0, room).replace(/-+$/, '')}${suffix}`;
}

export function validateConfig(config: SandboxConfig): void {
  const errors: string[] = [];
  // The staging bucket is "<project>-staging-<account>-<region>" and must fit in 63 characters.
  if (!/^[a-z][a-z0-9-]{1,24}$/.test(config.projectName)) {
    errors.push('projectName must be 2-25 characters of lowercase letters, digits and hyphens');
  }
  const names = config.workflows.map((w: WorkflowConfig) => w.name);
  if (!names.includes('base')) errors.push('workflows must include "base"');
  if (new Set(names).size !== names.length) errors.push('workflow names must be unique');
  for (const w of config.workflows) {
    if (!/^[a-z][a-z0-9-]*$/.test(w.name)) errors.push(`invalid workflow name "${w.name}"`);
    if (w.ephemeralStorageGiB < 21 || w.ephemeralStorageGiB > 200) {
      errors.push(`${w.name}: ephemeralStorageGiB must be 21-200`);
    }
  }
  if (config.bedrockModelArns.length === 0) errors.push('bedrockModelArns must not be empty');
  if (config.longRunningAlertHours * 60 <= (config.longRunningCheckMinutes ?? 30)) {
    errors.push('longRunningAlertHours must be longer than longRunningCheckMinutes');
  }
  if (errors.length > 0) throw new Error(`Invalid sandbox config:\n- ${errors.join('\n- ')}`);
}
