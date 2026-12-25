import { ECSClient, type Task } from '@aws-sdk/client-ecs';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { listRunningTasks, requireEnv } from './ecs-tasks';

const ecs = new ECSClient({});
const sns = new SNSClient({});

/**
 * Stateless anti-spam: true only in the first poll window after each multiple of the threshold
 * (6h, 12h, 18h, ...).
 */
export function shouldAlert(elapsedMs: number, thresholdMs: number, intervalMs: number): boolean {
  return elapsedMs >= thresholdMs && elapsedMs % thresholdMs < intervalMs;
}

export function buildAlert(task: Task, now: Date, region: string): { Subject: string; Message: string } {
  const taskArn = task.taskArn ?? 'unknown';
  const taskId = taskArn.split('/').pop() ?? taskArn;
  const cluster = task.clusterArn?.split('/').pop() ?? 'unknown';
  const workflow = task.taskDefinitionArn?.split('/').pop()?.split(':')[0] ?? 'unknown';
  const startedAt = task.startedAt ?? now;
  const minutes = Math.floor((now.getTime() - startedAt.getTime()) / 60_000);
  const elapsed = `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return {
    Subject: `Sandbox ${workflow} running for ${elapsed}`.slice(0, 100),
    Message: [
      `An OpenCode sandbox has been running for ${elapsed} and is still accruing cost.`,
      '',
      `Cluster:    ${cluster}`,
      `Workflow:   ${workflow}`,
      `Task ID:    ${taskId}`,
      `Task ARN:   ${taskArn}`,
      `Started at: ${startedAt.toISOString()} (UTC)`,
      `Elapsed:    ${elapsed}`,
      '',
      'Commit and push any work in it, then stop it with:',
      '',
      `aws ecs stop-task --region ${region} --cluster ${cluster} --task ${taskId}`,
    ].join('\n'),
  };
}

export async function handler(event: { time?: string } = {}): Promise<{ checked: number; alerted: number }> {
  const thresholdMs = Number(requireEnv('ALERT_HOURS')) * 3_600_000;
  const intervalMs = Number(requireEnv('CHECK_MINUTES')) * 60_000;
  const TopicArn = requireEnv('TOPIC_ARN');
  // The scheduled time is evenly spaced, unlike the actual start time, so a window is neither
  // missed nor hit twice because of delivery jitter.
  const now = event.time ? new Date(event.time) : new Date();

  const tasks = await listRunningTasks(ecs, requireEnv('CLUSTER_ARN'));
  const due = tasks.filter(
    (task) =>
      task.lastStatus === 'RUNNING' &&
      task.startedAt !== undefined &&
      shouldAlert(now.getTime() - task.startedAt.getTime(), thresholdMs, intervalMs),
  );
  for (const task of due) {
    await sns.send(new PublishCommand({ TopicArn, ...buildAlert(task, now, requireEnv('AWS_REGION')) }));
  }
  console.log(JSON.stringify({ checked: tasks.length, alerted: due.length }));
  return { checked: tasks.length, alerted: due.length };
}
