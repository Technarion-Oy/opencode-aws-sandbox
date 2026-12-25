#!/usr/bin/env bash
# Stops running sandboxes and waits until billing has ended.
set -euo pipefail
# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

usage() {
  cat <<'USAGE'
Usage: ./scripts/stop-sandbox.sh [--task-id <id> | --all] [--region <region>] [--profile <profile>]

Without --task-id or --all, stops the only running sandbox. Unpushed work in a sandbox is lost.
USAGE
}

task_id='' all=false REGION='' PROFILE=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --task-id) need_value "$@" && task_id="$2" && shift 2 ;;
    --region) need_value "$@" && REGION="$2" && shift 2 ;;
    --profile) need_value "$@" && PROFILE="$2" && shift 2 ;;
    --all) all=true && shift ;;
    -h | --help) usage && exit 0 ;;
    *) usage >&2 && die "unknown option '$1'" ;;
  esac
done
[ -z "$task_id" ] || [ "$all" = false ] || die "use either --task-id or --all"

init_aws
load_stack_outputs
cluster="$(stack_output ClusterName)"

running="$(active_tasks "$cluster")" || die "cannot list running sandboxes"
if [ -z "$running" ]; then
  echo "No sandbox is running."
  exit 0
fi
echo "Running sandboxes:"
printf '%s\n\n' "$running"
ids="$(cut -f 1 <<<"$running")"

if [ -n "$task_id" ]; then
  task_id="${task_id##*/}"
  grep -qxF "$task_id" <<<"$ids" || die "task '$task_id' is not running"
  ids="$task_id"
elif [ "$all" = false ] && [ "$(wc -l <<<"$ids")" -gt 1 ]; then
  die "more than one sandbox is running. Pass --task-id <id> or --all."
fi

for id in $ids; do
  echo "Stopping $id"
  aws ecs stop-task --cluster "$cluster" --task "$id" --reason "Stopped with stop-sandbox.sh" >/dev/null
done
# shellcheck disable=SC2086 # one argument per ID
aws ecs wait tasks-stopped --cluster "$cluster" --tasks $ids
echo "STOPPED. Compute and public IP billing has ended."
