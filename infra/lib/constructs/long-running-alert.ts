import { fileURLToPath } from 'node:url';
import { Duration } from 'aws-cdk-lib';
import type * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import type { SandboxConfig } from '../../../config/sandbox.config';
import { ScheduledClusterFunction } from './scheduled-cluster-function';

export interface LongRunningAlertProps {
  config: SandboxConfig;
  cluster: ecs.ICluster;
}

/** Emails an alert when a sandbox task has been running for too long. */
export class LongRunningAlert extends Construct {
  readonly topic: sns.Topic;

  constructor(scope: Construct, id: string, { config, cluster }: LongRunningAlertProps) {
    super(scope, id);
    const checkMinutes = config.longRunningCheckMinutes ?? 30;

    this.topic = new sns.Topic(this, 'Topic', { topicName: `${config.projectName}-alerts` });
    if (config.alertEmail) this.topic.addSubscription(new subscriptions.EmailSubscription(config.alertEmail));

    const checker = new ScheduledClusterFunction(this, 'Checker', {
      entry: fileURLToPath(new URL('../lambdas/long-running-task-alert.ts', import.meta.url)),
      cluster,
      schedule: events.Schedule.rate(Duration.minutes(checkMinutes)),
      environment: {
        TOPIC_ARN: this.topic.topicArn,
        ALERT_HOURS: String(config.longRunningAlertHours),
        CHECK_MINUTES: String(checkMinutes),
      },
    });
    this.topic.grantPublish(checker.handler);
  }
}
