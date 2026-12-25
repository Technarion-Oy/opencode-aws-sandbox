#!/usr/bin/env bash
# Starts a fresh sandbox and shows the VS Code tunnel login prompt.
set -euo pipefail
# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

usage() {
  cat <<'USAGE'
Usage: ./scripts/start-sandbox.sh [options]

  --workflow <name>          Workflow to run (default: base)
  --name <tunnel-name>       Name shown in VS Code, at most 20 characters (default: from the project and workflow)
  --idle-timeout <minutes>   Idle minutes before the sandbox stops; 0 disables (default: from the config)
  --force                    Start even if another sandbox is already running
  --list-workflows           List the deployed workflows and exit
  --region <region>          AWS region (default: from the config)
  --profile <profile>        AWS CLI profile
USAGE
}

# shellcheck disable=SC2034 # REGION and PROFILE are read by init_aws
workflow=base name='' idle_timeout='' force=false list=false REGION='' PROFILE=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --workflow) need_value "$@" && workflow="$2" && shift 2 ;;
    --name) need_value "$@" && name="$2" && shift 2 ;;
    --idle-timeout) need_value "$@" && idle_timeout="$2" && shift 2 ;;
    --region) need_value "$@" && REGION="$2" && shift 2 ;;
    --profile) need_value "$@" && PROFILE="$2" && shift 2 ;;
    --force) force=true && shift ;;
    --list-workflows) list=true && shift ;;
    -h | --help) usage && exit 0 ;;
    *) usage >&2 && die "unknown option '$1'" ;;
  esac
done
[ -z "$name" ] || [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$ ]] ||
  die "--name must be 1-20 letters, digits, '-' or '_' (a VS Code limit)"
[ -z "$idle_timeout" ] || [[ "$idle_timeout" =~ ^[0-9]{1,5}$ ]] || die "--idle-timeout must be a whole number of minutes"

init_aws
load_stack_outputs
workflows="$(stack_output TaskDefinitionArns)"
if [ "$list" = true ]; then
  jq -r 'keys[]' <<<"$workflows"
  exit 0
fi
task_definition="$(jq -r --arg name "$workflow" '.[$name] // empty' <<<"$workflows")"
[ -n "$task_definition" ] || die "unknown workflow '$workflow'. Available: $(jq -r 'keys | join(", ")' <<<"$workflows")"
cluster="$(stack_output ClusterName)"
subnets="$(stack_output PublicSubnetIds)"
security_group="$(stack_output SecurityGroupId)"
log_group="$(stack_output LogGroupName)"

running="$(active_tasks "$cluster")" || die "cannot list running sandboxes"
if [ -n "$running" ] && [ "$force" = false ]; then
  echo "A sandbox is already running:"
  echo
  printf '%s\n' "$running"
  echo
  [ -t 0 ] || die "not starting another one. Pass --force to do it anyway."
  read -r -p "Start another one? It is billed separately. [y/N] " answer
  case "$answer" in y | Y | yes) ;; *) echo "Nothing started." && exit 0 ;; esac
fi

if [ -z "$name" ]; then
  name="$(aws ecs describe-task-definition --task-definition "$task_definition" --output json |
    jq -r '.taskDefinition.containerDefinitions[0].environment[] | select(.name == "TUNNEL_NAME") | .value')"
fi
overrides="$(jq -cn --arg name "$name" --arg idle "$idle_timeout" '{containerOverrides: [{name: "sandbox", environment:
  ([{name: "TUNNEL_NAME", value: $name}] + if $idle == "" then [] else [{name: "IDLE_TIMEOUT_MINUTES", value: $idle}] end)}]}')"
network="$(jq -cn --arg subnets "$subnets" --arg group "$security_group" '{awsvpcConfiguration:
  {subnets: ($subnets | split(",")), securityGroups: [$group], assignPublicIp: "ENABLED"}}')"

echo "Starting '$workflow' in $REGION..."
result="$(aws ecs run-task --cluster "$cluster" --task-definition "$task_definition" --launch-type FARGATE --count 1 \
  --enable-execute-command --network-configuration "$network" --overrides "$overrides" --output json)"
task_arn="$(jq -r '.tasks[0].taskArn // empty' <<<"$result")"
[ -n "$task_arn" ] || die "ECS did not start the task: $(jq -c .failures <<<"$result")"
task_id="${task_arn##*/}"
stop_command="./scripts/stop-sandbox.sh --task-id $task_id --region $REGION${PROFILE:+ --profile $PROFILE}"
echo "Task ID: $task_id"
echo "Stop it: $stop_command"
trap 'echo; echo "The sandbox keeps running. Stop it: $stop_command"; exit 130' INT

echo "Waiting for the container (pulling the image takes a minute or two)..."
if ! aws ecs wait tasks-running --cluster "$cluster" --tasks "$task_arn"; then
  aws ecs describe-tasks --cluster "$cluster" --tasks "$task_arn" --output json |
    jq -r '.tasks[0] | "Status: \(.lastStatus)", "Reason: \(.stoppedReason // "unknown")", (.containers[] | .reason // empty)' >&2
  die "the sandbox did not reach RUNNING. If the image pull failed, check that images are baked and the GitHub secret is populated."
fi

echo "Running. Waiting for the VS Code login prompt..."
echo
token='' polls=0 prompted=false
while :; do
  # The log stream appears a few seconds after the container starts.
  if page="$(aws logs get-log-events --log-group-name "$log_group" --log-stream-name "$workflow/sandbox/$task_id" \
    --start-from-head ${token:+--next-token "$token"} --output json 2>/dev/null)"; then
    # An empty page's token can point past lines that are still being delivered, so keep the old one.
    token="$(jq -r --arg old "$token" 'if .events == [] then $old else .nextForwardToken end' <<<"$page")"
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      echo "  $line"
      if [[ "$line" =~ (https://[^[:space:]]+)\ and\ use\ code\ ([A-Z0-9-]+) ]]; then
        prompted=true
        echo
        echo "  =================================================="
        echo "   1. Open  ${BASH_REMATCH[1]}"
        echo "   2. Enter ${BASH_REMATCH[2]}"
        echo "   3. In VS Code: Remote Explorer > Tunnels > $name"
        echo "      and open the folder /workspace"
        echo "  =================================================="
        echo
      elif [[ "$line" == *https://vscode.dev/tunnel/* ]]; then
        echo
        echo "Tunnel '$name' is ready. Stop the sandbox when you are done:"
        echo "  $stop_command"
        exit 0
      fi
    done < <(jq -r '.events[].message' <<<"$page")
  fi
  polls=$((polls + 1))
  if [ $((polls % 10)) -eq 0 ]; then
    status="$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task_arn" --query 'tasks[0].lastStatus' --output text)"
    [ "$status" = RUNNING ] || die "the sandbox is $status. See log group $log_group."
    [ "$prompted" = true ] || [ "$polls" -lt 60 ] || die "no login prompt yet. The sandbox is still running; see log group $log_group. Stop it: $stop_command"
  fi
  sleep "${POLL_SECONDS:-3}"
done
