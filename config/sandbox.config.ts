export interface WorkflowConfig {
  /** Lowercase workflow name, e.g. "base", "wails3". */
  name: string;
  /** Path from the repository root, e.g. "images/workflows/wails3/Dockerfile". */
  dockerfilePath: string;
  /** Fargate CPU units, e.g. 2048, 4096. */
  cpu: number;
  /** Fargate memory in MiB, e.g. 4096, 8192. */
  memoryLimitMiB: number;
  /** Ephemeral task disk (21 - 200 GiB, $0 when idle). */
  ephemeralStorageGiB: number;
  /** Image tag the task definition runs. Default "latest". */
  imageTag?: string;
}

export interface SandboxConfig {
  projectName: string;
  /** Compute region. The scripts in scripts/ read this value too. */
  awsRegion: string;
  /** Region OpenCode sends Bedrock requests to. */
  bedrockRegion: string;
  /** Foundation-model and inference-profile ARNs the sandbox may invoke. */
  bedrockModelArns: string[];
  /** OpenCode default model, as "amazon-bedrock/<model or inference profile ID>". */
  defaultModel: string;
  cpuArchitecture: 'X86_64' | 'ARM64';
  /** GitHub user/org owning the repo and the ghcr.io namespace. */
  githubOwner: string;
  githubRepo: string;
  /** true = ECS pulls with the Secrets Manager credential. */
  ghcrImagesPrivate: boolean;
  /** Idle minutes before the in-container watchdog stops the task; 0 disables. */
  idleTimeoutMinutes: number;
  /** Grace period after boot for the VS Code device login. */
  idleStartupGraceMinutes: number;
  /** Subscribed to SNS alerts (needs a one-time confirmation). */
  alertEmail?: string;
  longRunningAlertHours: number;
  /** EventBridge cadence in minutes. Default 30. */
  longRunningCheckMinutes?: number;
  /** EventBridge cron fields in UTC, e.g. "0 22 * * ? *". Stops every running sandbox. */
  autoShutdownCronUtc?: string;
  /** Account-wide AWS Budgets alert at 80% and 100%; requires alertEmail. */
  monthlyBudgetUsd?: number;
  workflows: WorkflowConfig[];
}

export const sandboxConfig: SandboxConfig = {
  projectName: 'opencode-sandbox',
  awsRegion: 'eu-north-1',
  bedrockRegion: 'eu-north-1',

  // EU cross-region inference: requests stay in EU regions. An inference profile needs both
  // its own ARN and the underlying foundation model in every region it can route to.
  bedrockModelArns: [
    'arn:aws:bedrock:eu-north-1:*:inference-profile/eu.anthropic.claude-opus-5-5',
    'arn:aws:bedrock:eu-north-1:*:inference-profile/eu.anthropic.claude-sonnet-5-5',
    'arn:aws:bedrock:eu-north-1:*:inference-profile/eu.anthropic.claude-haiku-5-5',
    'arn:aws:bedrock:eu-north-1:*:inference-profile/eu.amazon.nova-2-lite-v1:0',
    'arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-opus-5-5',
    'arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-sonnet-5-5',
    'arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-haiku-5-5',
    'arn:aws:bedrock:eu-*::foundation-model/amazon.nova-2-lite-v1:0',
  ],
  defaultModel: 'amazon-bedrock/eu.anthropic.claude-opus-5-5',

  cpuArchitecture: 'X86_64',
  githubOwner: 'Technarion-Oy',
  githubRepo: 'opencode-aws-sandbox',
  ghcrImagesPrivate: true,

  idleTimeoutMinutes: 30,
  idleStartupGraceMinutes: 15,

  // Kept out of git: set the ALERT_EMAIL repository variable in GitHub (or export it locally).
  alertEmail: process.env.ALERT_EMAIL || undefined,
  longRunningAlertHours: 6,
  longRunningCheckMinutes: 30,
  autoShutdownCronUtc: '0 22 * * ? *', // Midnight in Helsinki (01:00 in summer)
  // monthlyBudgetUsd: 50,

  workflows: [
    {
      name: 'base',
      dockerfilePath: 'images/base/Dockerfile',
      cpu: 2048,
      memoryLimitMiB: 4096,
      ephemeralStorageGiB: 30,
    },
    {
      name: 'wails3',
      dockerfilePath: 'images/workflows/wails3/Dockerfile',
      cpu: 4096,
      memoryLimitMiB: 8192,
      ephemeralStorageGiB: 50,
    },
  ],
};
