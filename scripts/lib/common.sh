# shellcheck shell=bash
# shellcheck disable=SC2034 # variables are used by the sourcing scripts
# Shared helpers for the local scripts. Must stay compatible with macOS Bash 3.2.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

die() {
  echo "Error: $*" >&2
  exit 1
}

# Reads a plain string setting, e.g. `config_value awsRegion`, from config/sandbox.config.ts.
config_value() {
  sed -n "s/^  $1: '\([^']*\)',.*/\1/p" "$ROOT_DIR/config/sandbox.config.ts" | head -n 1
}

need_value() {
  if [ "$#" -lt 2 ] || [ -z "$2" ]; then die "$1 needs a value"; fi
}

# Uses REGION and PROFILE when set. Exports the region for every later aws call.
init_aws() {
  command -v aws >/dev/null || die "the AWS CLI is not installed: https://docs.aws.amazon.com/cli/"
  command -v jq >/dev/null || die "jq is not installed: https://jqlang.org/"
  if [ -n "${PROFILE:-}" ]; then export AWS_PROFILE="$PROFILE"; fi
  REGION="${REGION:-$(config_value awsRegion)}"
  [ -n "$REGION" ] || die "no region: pass --region"
  export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION" AWS_PAGER=""
  AWS_ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)" ||
    die "no valid AWS credentials. Log in (e.g. 'aws sso login') or pass --profile."
}

load_stack_outputs() {
  local stack
  stack="$(config_value projectName)-sandbox"
  STACK_OUTPUTS="$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs' --output json)" ||
    die "cannot read stack '$stack' in $REGION. Has the infrastructure been deployed?"
}

stack_output() {
  local value
  value="$(jq -r --arg key "$1" '.[] | select(.OutputKey == $key) | .OutputValue' <<<"$STACK_OUTPUTS")"
  [ -n "$value" ] || die "stack output '$1' is missing. Redeploy the infrastructure."
  printf '%s\n' "$value"
}

# Prints "<task id> <tab> <workflow> <tab> <status> <tab> <started at>" for each active task.
active_tasks() {
  local arns
  arns="$(aws ecs list-tasks --cluster "$1" --desired-status RUNNING --query 'taskArns[]' --output text)" || return 1
  [ -n "$arns" ] && [ "$arns" != None ] || return 0
  # shellcheck disable=SC2086 # one argument per ARN
  aws ecs describe-tasks --cluster "$1" --tasks $arns --output json |
    jq -r '.tasks[] | [(.taskArn | split("/") | last), (.taskDefinitionArn | split("/") | last | split(":") | first),
      .lastStatus, (.startedAt // "not started" | tostring)] | @tsv'
}
