import { DescribeTasksCommand, type ECSClient, paginateListTasks, type Task } from '@aws-sdk/client-ecs';

/** All tasks of the cluster that are meant to be running. */
export async function listRunningTasks(ecs: ECSClient, cluster: string): Promise<Task[]> {
  const tasks: Task[] = [];
  // A page holds at most 100 ARNs, which is also the DescribeTasks limit.
  for await (const page of paginateListTasks({ client: ecs }, { cluster, desiredStatus: 'RUNNING' })) {
    if (!page.taskArns?.length) continue;
    const described = await ecs.send(new DescribeTasksCommand({ cluster, tasks: page.taskArns }));
    tasks.push(...(described.tasks ?? []));
  }
  return tasks;
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}
