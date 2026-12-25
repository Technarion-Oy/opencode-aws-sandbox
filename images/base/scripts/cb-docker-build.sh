#!/usr/bin/env bash
# Runs a Docker build in AWS CodeBuild from local sources, because Fargate has no Docker daemon.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: cb-docker-build [options]

  --context <dir>         Build context (default: .)
  --dockerfile <path>     Dockerfile, relative to the context or the current directory (default: Dockerfile)
  --tag <image:tag>       Image tag (default: sandbox-build:local; must be on ghcr.io with --push)
  --push                  Push the image after a successful build
  --build-arg KEY=VALUE   Build argument, repeatable. Visible in CodeBuild: never pass secrets.
  --target <stage>        Build stage
  --test <command>        Shell command to run in the built image, before pushing
  --include-git           Include .git directories in the context
  -h, --help              Show this help

Exits 0 only if the build (and test and push) succeeded.
USAGE
}

die() {
  echo "cb-docker-build: $*" >&2
  exit 2
}

context=. dockerfile=Dockerfile tag=sandbox-build:local push=false target='' test_command='' include_git=false
build_args='[]'
while (($#)); do
  case "$1" in
    --context | --dockerfile | --tag | --build-arg | --target | --test)
      (($# >= 2)) || die "$1 needs a value"
      case "$1" in
        --context) context="$2" ;;
        --dockerfile) dockerfile="$2" ;;
        --tag) tag="$2" ;;
        --target) target="$2" ;;
        --test) test_command="$2" ;;
        --build-arg)
          [[ "$2" == *=* ]] || die "--build-arg must be KEY=VALUE"
          build_args="$(jq -c --arg value "$2" '. + [$value]' <<<"$build_args")"
          ;;
      esac
      shift 2
      ;;
    --push) push=true && shift ;;
    --include-git) include_git=true && shift ;;
    -h | --help) usage && exit 0 ;;
    *) die "unknown option '$1' (see --help)" ;;
  esac
done

: "${DOCKER_BUILD_S3_BUCKET:?is not set}" "${DOCKER_BUILD_CODEBUILD_PROJECT:?is not set}" "${AWS_REGION:?is not set}"
[[ -d "$context" ]] || die "context '$context' is not a directory"
[[ "$push" == false || "$tag" == ghcr.io/*/* ]] || die "--push needs a tag like ghcr.io/<owner>/<image>:<tag>"
context="$(cd "$context" && pwd -P)"

# Express the Dockerfile path relative to the context.
if [[ "$dockerfile" != /* && -f "$context/$dockerfile" ]]; then
  dockerfile="${dockerfile#./}"
elif [[ -f "$dockerfile" ]]; then
  dockerfile="$(cd "$(dirname "$dockerfile")" && pwd -P)/$(basename "$dockerfile")"
  [[ "$dockerfile" == "$context"/* ]] || die "the Dockerfile must be inside the context"
  dockerfile="${dockerfile#"$context"/}"
else
  die "Dockerfile '$dockerfile' not found"
fi

workdir="$(mktemp -d)"
build_id=''
cleanup() {
  local status=$?
  trap - EXIT
  rm -rf "$workdir"
  if [[ -n "$build_id" ]]; then
    echo "Stopping $build_id" >&2
    aws codebuild stop-build --id "$build_id" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Docker applies .dockerignore itself in CodeBuild. Skipping its plain directory and file names here
# only makes the upload smaller, so wildcards and files with "!" exceptions are left to Docker.
prune=()
[[ "$include_git" == true ]] || prune+=(-o -name .git)
if [[ -f "$context/.dockerignore" ]] && ! grep -q '^[[:space:]]*!' "$context/.dockerignore"; then
  while IFS= read -r pattern || [[ -n "$pattern" ]]; do
    pattern="$(sed -e 's/[[:space:]]*$//' -e 's/^[[:space:]]*//' -e 's#^\./##' -e 's#^/##' -e 's#/$##' <<<"$pattern")"
    literal="${pattern#\*\*/}"
    case "$literal" in '' | . | \#* | *[\*\?\[\\]* | *..* | .dockerignore) continue ;; esac
    case "$dockerfile" in "$literal" | "$literal"/* | */"$literal" | */"$literal"/*) continue ;; esac
    if [[ "$pattern" == "$literal" ]]; then
      prune+=(-o -path "./$literal")
    elif [[ "$literal" != */* ]]; then
      prune+=(-o -name "$literal")
    fi
  done <"$context/.dockerignore"
fi

echo "Packaging $context"
# The tarball inside the zip preserves symlinks and permissions.
(cd "$context" && find . \( -false ${prune[@]+"${prune[@]}"} \) -prune -o -print0) >"$workdir/files"
tar -czf "$workdir/context.tar.gz" -C "$context" --no-recursion --null -T "$workdir/files"
(cd "$workdir" && zip -q0 source.zip context.tar.gz)

key="docker-workflows/$(date -u +%Y%m%dT%H%M%SZ)-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')/source.zip"
aws s3 cp --only-show-errors "$workdir/source.zip" "s3://$DOCKER_BUILD_S3_BUCKET/$key"

jq -n --arg project "$DOCKER_BUILD_CODEBUILD_PROJECT" --arg source "$DOCKER_BUILD_S3_BUCKET/$key" \
  --arg dockerfile "$dockerfile" --arg tag "$tag" --arg push "$push" --arg args "$build_args" \
  --arg target "$target" --arg test "$test_command" '{
    projectName: $project,
    sourceTypeOverride: "S3",
    sourceLocationOverride: $source,
    environmentVariablesOverride: ({
      DOCKERFILE_PATH: $dockerfile, IMAGE_TAG: $tag, PUSH_IMAGE: $push,
      BUILD_ARGS: $args, BUILD_TARGET: $target, TEST_COMMAND: $test
    } | to_entries | map({name: .key, value: .value, type: "PLAINTEXT"}))
  }' >"$workdir/request.json"
build_id="$(aws codebuild start-build --cli-input-json "file://$workdir/request.json" --query build.id --output text)"
echo "Started $build_id"

log_token=''
# Prints new log events. Returns 1 when there were none.
print_logs() {
  local group stream page next
  group="$(jq -r '.logs.groupName // empty' <<<"$1")"
  stream="$(jq -r '.logs.streamName // empty' <<<"$1")"
  [[ -n "$group" && -n "$stream" ]] || return 1
  page="$(aws logs get-log-events --log-group-name "$group" --log-stream-name "$stream" --start-from-head \
    ${log_token:+--next-token "$log_token"} --output json 2>/dev/null)" || return 1
  jq -j '.events[].message' <<<"$page"
  next="$(jq -r .nextForwardToken <<<"$page")"
  [[ "$next" != "$log_token" ]] || return 1
  log_token="$next"
}

failures=0
while :; do
  if ! build="$(aws codebuild batch-get-builds --ids "$build_id" --query 'builds[0]' --output json)"; then
    ((++failures < 5)) || exit 1
    sleep 5
    continue
  fi
  failures=0
  status="$(jq -r .buildStatus <<<"$build")"
  if [[ "$status" != IN_PROGRESS ]]; then break; fi
  print_logs "$build" || true
  sleep "${CB_POLL_SECONDS:-3}"
done
finished_id="$build_id"
build_id='' # Finished, so cleanup must not stop it.
sleep "${CB_POLL_SECONDS:-3}" # The last log lines can arrive after the status.
while print_logs "$build"; do :; done

echo "Build $finished_id: $status"
[[ "$status" == SUCCEEDED ]]
