#!/usr/bin/env bash
# Creates the IAM user GitHub Actions uses, and prints a new access key once. Run it as an AWS admin.
set -euo pipefail
# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

usage() {
  cat <<'USAGE'
Usage: ./scripts/create-gha-iam-user.sh [options]

  --user-name <name>      IAM user (default: <project-name>-gha-deployer)
  --project-name <name>   Must match projectName in config/sandbox.config.ts (the default)
  --region <region>       Must match awsRegion in config/sandbox.config.ts (the default)
  --profile <profile>     AWS CLI profile with IAM admin rights

Safe to run again: it updates the policy and creates another access key.
USAGE
}

user_name='' project='' REGION='' PROFILE=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --user-name) need_value "$@" && user_name="$2" && shift 2 ;;
    --project-name) need_value "$@" && project="$2" && shift 2 ;;
    --region) need_value "$@" && REGION="$2" && shift 2 ;;
    --profile) need_value "$@" && PROFILE="$2" && shift 2 ;;
    -h | --help) usage && exit 0 ;;
    *) usage >&2 && die "unknown option '$1'" ;;
  esac
done
project="${project:-$(config_value projectName)}"
user_name="${user_name:-$project-gha-deployer}"
init_aws

if error="$(aws iam get-user --user-name "$user_name" 2>&1 >/dev/null)"; then
  echo "Reusing IAM user $user_name"
elif [[ "$error" == *NoSuchEntity* ]]; then
  echo "Creating IAM user $user_name"
  aws iam create-user --user-name "$user_name" \
    --tags "Key=Project,Value=$project" Key=Purpose,Value=github-actions-ci >/dev/null
else
  die "$error"
fi

bucket="arn:aws:s3:::$project-staging-$AWS_ACCOUNT_ID-$REGION"
policy="$(jq -n --arg account "$AWS_ACCOUNT_ID" --arg region "$REGION" --arg project "$project" --arg bucket "$bucket" '{
  Version: "2012-10-17",
  Statement: [
    {Sid: "CdkBootstrapRoles", Effect: "Allow", Action: "sts:AssumeRole",
      Resource: "arn:aws:iam::\($account):role/cdk-hnb659fds-*"},
    {Sid: "ReadStackOutputs", Effect: "Allow", Action: "cloudformation:DescribeStacks",
      Resource: "arn:aws:cloudformation:\($region):\($account):stack/\($project)-*/*"},
    {Sid: "UploadImageContext", Effect: "Allow", Action: ["s3:PutObject", "s3:GetObject"],
      Resource: "\($bucket)/image-baker/*"},
    {Sid: "ListImageContext", Effect: "Allow", Action: "s3:ListBucket", Resource: $bucket,
      Condition: {StringLike: {"s3:prefix": "image-baker/*"}}},
    {Sid: "BakeImages", Effect: "Allow",
      Action: ["codebuild:StartBuildBatch", "codebuild:BatchGetBuildBatches", "codebuild:BatchGetBuilds"],
      Resource: "arn:aws:codebuild:\($region):\($account):project/\($project)-image-baker"},
    {Sid: "ReadBakeLogs", Effect: "Allow", Action: "logs:GetLogEvents",
      Resource: "arn:aws:logs:\($region):\($account):log-group:/codebuild/\($project)/image-baker:*"}
  ]
}')"
aws iam put-user-policy --user-name "$user_name" --policy-name "$project-gha-ci-policy" --policy-document "$policy"
echo "Applied policy $project-gha-ci-policy"

key_count="$(aws iam list-access-keys --user-name "$user_name" --query 'length(AccessKeyMetadata)' --output text)"
if [ "$key_count" -ge 2 ]; then
  aws iam list-access-keys --user-name "$user_name" --output table >&2
  die "$user_name already has 2 access keys, the AWS maximum. Delete an unused one and run this again:
  aws iam delete-access-key --user-name $user_name --access-key-id <AccessKeyId>"
fi

# The secret key is only ever held in memory and printed here.
key="$(aws iam create-access-key --user-name "$user_name" --output json)"
cat <<OUTPUT

================================================================
AWS_ACCESS_KEY_ID:     $(jq -r .AccessKey.AccessKeyId <<<"$key")
AWS_SECRET_ACCESS_KEY: $(jq -r .AccessKey.SecretAccessKey <<<"$key")
AWS_REGION:            $REGION
================================================================

Add all three in GitHub: Settings > Secrets and variables > Actions > New repository secret.
AWS_SECRET_ACCESS_KEY is shown only this once. Clear your terminal scrollback afterwards.
OUTPUT
