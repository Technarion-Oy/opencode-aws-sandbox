import type { SandboxConfig } from '../../config/sandbox.config';
import { imageRepository } from './naming';

/**
 * Logs in to ghcr.io with the Secrets Manager credential. While the secret still holds the
 * placeholder it fails if REQUIRE_LOGIN=true, and otherwise continues anonymously.
 */
const GHCR_LOGIN = `
secret="$(aws secretsmanager get-secret-value --secret-id "$GITHUB_SECRET_ID" --query SecretString --output text)"
ghcr_user="$(jq -r .username <<<"$secret")"
ghcr_token="$(jq -r .password <<<"$secret")"
unset secret
if [ "$ghcr_token" = "PLACEHOLDER_REPLACE_ME" ]; then
  if [ "$REQUIRE_LOGIN" = "true" ]; then
    echo "ERROR: secret $GITHUB_SECRET_ID still holds the placeholder. Store a GitHub username and PAT in it first." >&2
    exit 1
  fi
  echo "GitHub credential is not populated; continuing without ghcr.io login."
else
  printf '%s' "$ghcr_token" | docker login ghcr.io --username "$ghcr_user" --password-stdin
fi
unset ghcr_token
`;

export const IMAGE_BAKER_SCRIPT = `
set -euo pipefail
REQUIRE_LOGIN=true
${GHCR_LOGIN}
echo "Building $IMAGE_REPOSITORY:$IMAGE_TAG from $DOCKERFILE_PATH"
docker buildx create --use --driver docker-container
args=(
  --push
  --provenance=false
  --file "$DOCKERFILE_PATH"
  --tag "$IMAGE_REPOSITORY:$IMAGE_TAG"
  --tag "$IMAGE_REPOSITORY:latest"
  --label "org.opencontainers.image.source=$SOURCE_REPOSITORY_URL"
  --label "org.opencontainers.image.revision=$IMAGE_TAG"
  --cache-to "type=registry,ref=$IMAGE_REPOSITORY:buildcache,mode=max,ignore-error=true"
)
if [ "\${BASE_REPOSITORY:-}" != "" ]; then
  args+=(--build-arg "BASE_IMAGE=$BASE_REPOSITORY:$IMAGE_TAG")
fi
if [ "\${NO_CACHE:-false}" = "true" ]; then
  args+=(--no-cache)
else
  args+=(--cache-from "type=registry,ref=$IMAGE_REPOSITORY:buildcache")
fi
docker buildx build "\${args[@]}" .
`;

export const DOCKER_WORKFLOW_SCRIPT = `
set -euo pipefail
REQUIRE_LOGIN="$PUSH_IMAGE"
${GHCR_LOGIN}
context="$(mktemp -d)"
tar -xzf context.tar.gz -C "$context"
cd "$context"
args=(--file "$DOCKERFILE_PATH" --tag "$IMAGE_TAG")
if [ -n "$BUILD_TARGET" ]; then args+=(--target "$BUILD_TARGET"); fi
while IFS= read -r encoded; do
  args+=(--build-arg "$(base64 -d <<<"$encoded")")
done < <(jq -r '.[] | @base64' <<<"$BUILD_ARGS")
docker build "\${args[@]}" .
if [ -n "$TEST_COMMAND" ]; then
  echo "Running test command in $IMAGE_TAG"
  docker run --rm --entrypoint /bin/sh "$IMAGE_TAG" -c "$TEST_COMMAND"
fi
if [ "$PUSH_IMAGE" = "true" ]; then docker push "$IMAGE_TAG"; fi
`;

const base = (script: string) => ({
  version: 0.2, // A number: CodeBuild batch builds reject the string '0.2'.
  env: { shell: 'bash' },
  phases: { build: { commands: [script] } },
});

export const batchIdentifier = (workflowName: string): string =>
  workflowName === 'base' ? 'build_base' : `build_workflow_${workflowName.replaceAll('-', '_')}`;

/** Build graph: build_base first, then every other workflow in parallel. */
export function imageBakerBuildSpec(config: SandboxConfig): Record<string, unknown> {
  return {
    ...base(IMAGE_BAKER_SCRIPT),
    batch: {
      'fast-fail': false,
      'build-graph': config.workflows.map((w) => ({
        identifier: batchIdentifier(w.name),
        ...(w.name === 'base' ? {} : { 'depend-on': ['build_base'] }),
        env: {
          variables: {
            DOCKERFILE_PATH: w.dockerfilePath,
            IMAGE_REPOSITORY: imageRepository(config, w.name),
            ...(w.name === 'base' ? {} : { BASE_REPOSITORY: imageRepository(config, 'base') }),
          },
        },
      })),
    },
  };
}

export const dockerWorkflowBuildSpec = (): Record<string, unknown> => base(DOCKER_WORKFLOW_SCRIPT);
