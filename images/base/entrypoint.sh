#!/usr/bin/env bash
# Container entrypoint: GitHub auth, agent context, VS Code tunnel and idle watchdog.
set -uo pipefail

log() { echo "[sandbox] $*"; }

setup_github() {
  if [[ -z "${GH_TOKEN:-}" || "$GH_TOKEN" == "PLACEHOLDER_REPLACE_ME" ]]; then
    unset GH_TOKEN # gh would otherwise keep trying the placeholder.
    log "WARNING: no GitHub token. Store a fine-grained GitHub PAT in the AWS Secrets Manager secret"
    log "WARNING: '<projectName>/github-token', then run 'refresh-github-token'."
    return
  fi
  # Store the token in gh's own config instead of the environment, so refresh-github-token can
  # replace it for shells that are already running.
  local token="$GH_TOKEN"
  unset GH_TOKEN
  if ! gh auth login --hostname github.com --insecure-storage --with-token <<<"$token"; then
    log "WARNING: 'gh auth login' failed, so GH_TOKEN stays set and 'refresh-github-token' cannot replace it."
    export GH_TOKEN="$token"
  fi
  unset token
  gh auth setup-git --hostname github.com || log "WARNING: 'gh auth setup-git' failed."

  local name="${GIT_USER_NAME:-}" email="${GIT_USER_EMAIL:-}" user
  if [[ -z "$name" || -z "$email" ]]; then
    if user="$(gh api user 2>/dev/null)"; then
      name="${name:-$(jq -r '.name // .login' <<<"$user")}"
      email="${email:-$(jq -r '"\(.id)+\(.login)@users.noreply.github.com"' <<<"$user")}"
    else
      log "WARNING: GitHub rejected the token, or is unreachable. Check it with 'gh auth status'."
    fi
  fi
  [[ -n "$name" ]] && git config --global user.name "$name"
  [[ -n "$email" ]] && git config --global user.email "$email"
}

setup_opencode() {
  local config="$HOME/.config/opencode"
  mkdir -p "$config"
  # A symlink, so OpenCode sees one file here and in "instructions" and loads it once.
  ln -sfn /opt/opencode/context/base/AGENTS.md "$config/AGENTS.md"
  # A copy, so it can be changed during the session.
  [[ -e "$config/opencode.json" ]] || cp /opt/opencode/default-opencode.json "$config/opencode.json"
}

# Claude Code and Antigravity each read one global instructions file, so join all guides into it.
setup_subscription_agents() {
  local context="${CONTEXT_DIR:-/opt/opencode/context}" target guide
  for target in "$HOME/.claude/CLAUDE.md" "$HOME/.gemini/AGENTS.md"; do
    [[ -e "$target" ]] && continue
    mkdir -p "$(dirname "$target")"
    for guide in "$context"/base/*.md "$context"/workflow/*.md; do
      [[ -r "$guide" ]] && { cat "$guide"; echo; }
    done >"$target"
  done
}

run_tunnel() {
  # GitHub PATs do not work here: the tunnel service needs its own device login.
  until code tunnel user login --provider github; do
    log "VS Code login did not complete, retrying."
    sleep 5
  done
  # By default the server holds a dropped session (e.g. a sleeping laptop) for 3 hours, which would
  # keep the idle watchdog from counting.
  exec code tunnel --accept-server-license-terms --name "$TUNNEL_NAME" --reconnection-grace-time 600
}

export IDLE_SHUTDOWN_MARKER=/tmp/sandbox-idle-shutdown
rm -f "$IDLE_SHUTDOWN_MARKER"
export TUNNEL_NAME="${TUNNEL_NAME:-opencode-sandbox}"

setup_github
setup_opencode
setup_subscription_agents

log "Starting VS Code tunnel '$TUNNEL_NAME' (workflow: ${WORKFLOW_NAME:-base})."
run_tunnel &
tunnel_pid=$!
idle-watchdog "$tunnel_pid" &
watchdog_pid=$!

stopping=false
# shellcheck disable=SC2317,SC2329 # called by the trap
stop() {
  stopping=true
  kill -TERM "$tunnel_pid" "$watchdog_pid" 2>/dev/null
}
trap stop TERM INT

# A trapped signal interrupts `wait`, so wait again until the tunnel is really gone.
while :; do
  wait "$tunnel_pid"
  status=$?
  kill -0 "$tunnel_pid" 2>/dev/null || break
done
kill -TERM "$watchdog_pid" 2>/dev/null

if [[ "$stopping" == true || -e "$IDLE_SHUTDOWN_MARKER" ]]; then
  log "Sandbox stopped."
  exit 0
fi
log "VS Code tunnel exited with status $status."
exit "$status"
