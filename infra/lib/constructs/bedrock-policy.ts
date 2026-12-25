import * as iam from 'aws-cdk-lib/aws-iam';

/** Invoke only the allowlisted models. */
export function bedrockPolicyStatements(modelArns: string[]): iam.PolicyStatement[] {
  const profileArns = modelArns.filter((arn) => arn.includes(':inference-profile/'));
  return [
    new iam.PolicyStatement({
      sid: 'BedrockInvoke',
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: modelArns,
    }),
    ...(profileArns.length > 0
      ? [
          new iam.PolicyStatement({
            sid: 'BedrockDescribeProfiles',
            actions: ['bedrock:GetInferenceProfile'],
            resources: profileArns,
          }),
        ]
      : []),
    // These list actions do not support resource-level permissions. They only reveal the public catalog.
    new iam.PolicyStatement({
      sid: 'BedrockList',
      actions: ['bedrock:ListFoundationModels', 'bedrock:ListInferenceProfiles'],
      resources: ['*'],
    }),
  ];
}
