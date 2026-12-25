import { createHash } from 'node:crypto';
import { RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId, PhysicalResourceIdReference } from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';

export interface MonthlyBudgetProps {
  /** The budget is called "<namePrefix>-<hash>". */
  namePrefix: string;
  limitUsd: number;
  email: string;
}

/**
 * Account-wide monthly budget with email alerts at 80% and 100%.
 *
 * Calls the Budgets API, because CloudFormation offers AWS::Budgets::Budget only in some regions
 * (not in eu-north-1).
 */
export class MonthlyBudget extends Construct {
  constructor(scope: Construct, id: string, { namePrefix, limitUsd, email }: MonthlyBudgetProps) {
    super(scope, id);
    const stack = Stack.of(this);
    // New settings give a new name, so CloudFormation creates the new budget and deletes the old one.
    const hash = createHash('sha256').update(JSON.stringify([limitUsd, email])).digest('hex').slice(0, 8);
    const name = `${namePrefix}-${hash}`;
    const call = { service: 'Budgets', region: 'us-east-1' };

    const create = {
      ...call,
      action: 'createBudget',
      parameters: {
        AccountId: stack.account,
        Budget: {
          BudgetName: name,
          BudgetType: 'COST',
          TimeUnit: 'MONTHLY',
          BudgetLimit: { Amount: String(limitUsd), Unit: 'USD' },
        },
        NotificationsWithSubscribers: [80, 100].map((Threshold) => ({
          Notification: {
            NotificationType: 'ACTUAL',
            ComparisonOperator: 'GREATER_THAN',
            Threshold,
            ThresholdType: 'PERCENTAGE',
          },
          Subscribers: [{ SubscriptionType: 'EMAIL', Address: email }],
        })),
      },
      physicalResourceId: PhysicalResourceId.of(name),
      ignoreErrorCodesMatching: 'DuplicateRecordException',
    };

    new AwsCustomResource(this, 'Resource', {
      resourceType: 'Custom::MonthlyBudget',
      onCreate: create,
      onUpdate: create,
      onDelete: {
        ...call,
        action: 'deleteBudget',
        parameters: { AccountId: stack.account, BudgetName: new PhysicalResourceIdReference() },
        ignoreErrorCodesMatching: 'NotFoundException',
      },
      installLatestAwsSdk: false,
      logGroup: new logs.LogGroup(this, 'Logs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      policy: AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['budgets:ModifyBudget'],
          resources: [`arn:${stack.partition}:budgets::${stack.account}:budget/${namePrefix}-*`],
        }),
      ]),
    });
  }
}
