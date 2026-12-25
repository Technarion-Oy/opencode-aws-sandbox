import { ECSClient, StopTaskCommand } from '@aws-sdk/client-ecs';
import { listRunningTasks, requireEnv } from './ecs-tasks';

const ecs = new ECSClient({});

/** Stops every sandbox task that is still running. */
export async function handler(): Promise<{ stopped: number }> {
  const cluster = requireEnv('CLUSTER_ARN');
  const tasks = await listRunningTasks(ecs, cluster);
  const results = await Promise.allSettled(
    tasks.map((task) =>
      ecs.send(new StopTaskCommand({ cluster, task: task.taskArn, reason: 'Nightly safety shutdown' })),
    ),
  );
  const failures = results.filter((result) => result.status === 'rejected');
  console.log(JSON.stringify({ found: tasks.length, stopped: tasks.length - failures.length }));
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      `Failed to stop ${failures.length} task(s)`,
    );
  }
  return { stopped: tasks.length };
}
