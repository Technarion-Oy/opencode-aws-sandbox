#!/usr/bin/env bash
# Uploads the image sources and runs the CodeBuild batch. Called by bake-images.yml.
# Needs AWS credentials and region in the environment, plus IMAGE_TAG and optionally NO_CACHE.
set -euo pipefail
# shellcheck source=../lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
cd "$ROOT_DIR"

: "${IMAGE_TAG:?}"
[[ "$IMAGE_TAG" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "invalid image tag '$IMAGE_TAG'"
project="$(config_value projectName)"
poll="${POLL_SECONDS:-15}"

output() {
  aws cloudformation describe-stacks --stack-name "$project-$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}

# A push that changes the config also starts deploy-infra.yml. Wait for it, so the build graph
# includes any new workflow.
expected="$(shasum -a 256 config/sandbox.config.ts | cut -d ' ' -f 1)"
for attempt in $(seq 1 80); do
  deployed="$(output codebuild ConfigHash || true)"
  [ "$deployed" != "$expected" ] || break
  [ "$attempt" -lt 80 ] || die "the deployed config does not match config/sandbox.config.ts. Run 'Deploy infrastructure' first."
  [ "$attempt" -gt 1 ] || echo "Waiting for the infrastructure deployment of this config..."
  sleep "$poll"
done

bucket="$(output foundation StagingBucketName)"
baker="$(output codebuild ImageBakerProjectName)"
key="image-baker/$IMAGE_TAG/source.zip"

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT
zip -qr "$workdir/source.zip" images context
aws s3 cp --only-show-errors "$workdir/source.zip" "s3://$bucket/$key"

id="$(aws codebuild start-build-batch --project-name "$baker" \
  --source-type-override S3 --source-location-override "$bucket/$key" \
  --environment-variables-override "name=IMAGE_TAG,value=$IMAGE_TAG" "name=NO_CACHE,value=${NO_CACHE:-false}" \
  --query buildBatch.id --output text)"
echo "Started $id with tag $IMAGE_TAG"

previous=''
while :; do
  batch="$(aws codebuild batch-get-build-batches --ids "$id" --query 'buildBatches[0]' --output json)"
  progress="$(jq -r '.buildGroups // [] | map("\(.identifier)=\(.currentBuildSummary.buildStatus // "PENDING")") | join("  ")' <<<"$batch")"
  [ "$progress" = "$previous" ] || echo "$progress"
  previous="$progress"
  status="$(jq -r .buildBatchStatus <<<"$batch")"
  [ "$status" = IN_PROGRESS ] || break
  sleep "$poll"
done
echo "Batch $status"
[ "$status" != SUCCEEDED ] || exit 0

jq -r '.phases[]? | .contexts[]? | .message // empty' <<<"$batch"
for build in $(jq -r '.buildGroups // [] | .[].currentBuildSummary
  | select(.buildStatus | IN("FAILED", "FAULT", "TIMED_OUT")) | .arn | split("/") | last' <<<"$batch"); do
  echo "::group::Log of $build"
  logs="$(aws codebuild batch-get-builds --ids "$build" --query 'builds[0].logs' --output json)"
  aws logs get-log-events --log-group-name "$(jq -r .groupName <<<"$logs")" \
    --log-stream-name "$(jq -r .streamName <<<"$logs")" --limit 300 --output json | jq -j '.events[].message' || true
  echo "::endgroup::"
done
exit 1
