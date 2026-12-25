import { DescribeTasksCommand, ECSClient, ListTasksCommand, StopTaskCommand } from '@aws-sdk/client-ecs';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler as alertHandler, shouldAlert } from '../lib/lambdas/long-running-task-alert';
import { handler as shutdownHandler } from '../lib/lambdas/nightly-shutdown';

const ecs = mockClient(ECSClient);
const sns = mockClient(SNSClient);
const HOUR = 3_600_000;
const NOW = new Date('2026-01-10T12:00:00Z');
const arn = 'arn:aws:ecs:eu-north-1:123456789012';

function runningFor(...hours: number[]) {
  const tasks = hours.map((h, i) => ({
    taskArn: `${arn}:task/opencode-sandbox-cluster/task${i}`,
    clusterArn: `${arn}:cluster/opencode-sandbox-cluster`,
    taskDefinitionArn: `${arn}:task-definition/opencode-sandbox-wails3:7`,
    lastStatus: 'RUNNING',
    startedAt: new Date(NOW.getTime() - h * HOUR),
  }));
  ecs.on(ListTasksCommand).resolves({ taskArns: tasks.map((t) => t.taskArn) });
  ecs.on(DescribeTasksCommand).resolves({ tasks });
}

beforeEach(() => {
  ecs.reset();
  sns.reset();
  sns.on(PublishCommand).resolves({});
  Object.assign(process.env, {
    AWS_REGION: 'eu-north-1',
    CLUSTER_ARN: `${arn}:cluster/opencode-sandbox-cluster`,
    TOPIC_ARN: 'arn:aws:sns:eu-north-1:123456789012:opencode-sandbox-alerts',
    ALERT_HOURS: '6',
    CHECK_MINUTES: '30',
  });
});

describe('long-running alert', () => {
  it.each([
    [5.99, false],
    [6, true],
    [6.49, true],
    [6.5, false],
    [11.9, false],
    [12.2, true],
    [18, true],
  ])('after %d hours: %s', (hours, expected) => {
    expect(shouldAlert(hours * HOUR, 6 * HOUR, 0.5 * HOUR)).toBe(expected);
  });

  it('alerts exactly once per 6 hours of 30-minute polls', () => {
    for (const offset of [0, 1, 1799]) {
      const alerts = Array.from({ length: 36 }, (_, i) => shouldAlert(i * 0.5 * HOUR + offset * 1000, 6 * HOUR, 0.5 * HOUR));
      expect(alerts.filter(Boolean)).toHaveLength(2);
    }
  });

  it('publishes the task details and a stop command, using the scheduled time', async () => {
    runningFor(1, 6.25);
    expect(await alertHandler({ time: NOW.toISOString() })).toEqual({ checked: 2, alerted: 1 });
    const [call] = sns.commandCalls(PublishCommand);
    expect(call?.args[0].input.Subject).toBe('Sandbox opencode-sandbox-wails3 running for 6h 15m');
    const message = call?.args[0].input.Message ?? '';
    expect(message).toContain('2026-01-10T05:45:00.000Z');
    expect(message).toContain(
      'aws ecs stop-task --region eu-north-1 --cluster opencode-sandbox-cluster --task task1',
    );
  });

  it('stays quiet without tasks', async () => {
    ecs.on(ListTasksCommand).resolves({ taskArns: [] });
    expect(await alertHandler()).toEqual({ checked: 0, alerted: 0 });
    expect(ecs.commandCalls(DescribeTasksCommand)).toHaveLength(0);
  });
});

describe('nightly shutdown', () => {
  it('stops every task', async () => {
    runningFor(1, 2);
    ecs.on(StopTaskCommand).resolves({});
    expect(await shutdownHandler()).toEqual({ stopped: 2 });
  });

  it('tries every task before failing', async () => {
    runningFor(1, 2);
    ecs.on(StopTaskCommand).rejectsOnce(new Error('boom')).resolves({});
    await expect(shutdownHandler()).rejects.toThrow('Failed to stop 1 task(s)');
    expect(ecs.commandCalls(StopTaskCommand)).toHaveLength(2);
  });
});
