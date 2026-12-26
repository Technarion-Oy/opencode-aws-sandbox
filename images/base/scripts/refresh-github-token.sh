#!/usr/bin/env bash
# Reads the GitHub token from AWS Secrets Manager again and logs gh and git in with it, so a token
# replaced after the sandbox started works without starting a new sandbox.
set -euo pipefail

log() { echo "refresh-github-token: $*" >&2; }

: "${GITHUB_TOKEN_SECRET_ID:?is not set}"
# gh refuses to log in while either is set, and would keep using the old token.
unset GH_TOKEN GITHUB_TOKEN

token="$(aws secretsmanager get-secret-value --secret-id "$GITHUB_TOKEN_SECRET_ID" \
  --query SecretString --output text)" || { log "could not read the secret."; exit 1; }
if [[ -z "$token" || "$token" == "PLACEHOLDER_REPLACE_ME" ]]; then
  log "the secret holds no token yet. Store a fine-grained GitHub PAT in it first."
  exit 1
fi

gh auth login --hostname github.com --insecure-storage --with-token <<<"$token" \
  || { log "GitHub rejected the token."; exit 1; }
unset token
gh auth setup-git --hostname github.com

login="$(gh api user --jq .login)" || { log "GitHub rejected the token."; exit 1; }
echo "GitHub token refreshed for $login."
