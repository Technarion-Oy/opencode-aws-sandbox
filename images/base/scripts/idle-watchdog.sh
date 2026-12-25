#!/usr/bin/env bash
# Stops the sandbox after a period without activity.
# Usage: idle-watchdog <pid to terminate>
#
# The *_ROOT and CONFIG_DIR variables exist for tests.
set -uo pipefail

target_pid="${1:?usage: idle-watchdog <pid>}"
CONFIG_DIR="${WATCHDOG_CONFIG_DIR:-/opt/opencode}"
PTS_ROOT="${WATCHDOG_PTS_ROOT:-/dev/pts}"
CGROUP_ROOT="${WATCHDOG_CGROUP_ROOT:-/sys/fs/cgroup}"
PROC_STAT="${WATCHDOG_PROC_STAT:-/proc/stat}"
WORKSPACE="${WATCHDOG_WORKSPACE:-/workspace}"
SHUTDOWN_MARKER="${IDLE_SHUTDOWN_MARKER:-/tmp/sandbox-idle-shutdown}"

SETTINGS="IDLE_TIMEOUT_MINUTES IDLE_STARTUP_GRACE_MINUTES IDLE_CHECK_INTERVAL_SECONDS IDLE_WARN_BEFORE_MINUTES
CPU_ACTIVE_THRESHOLD_PERCENT PTY_IDLE_WINDOW_SECONDS CHECK_VSCODE_EXTENSION_HOST CHECK_ECS_EXEC_SESSION
WATCHED_PROCESS_REGEX KEEPALIVE_FILE"

log() { echo "[idle-watchdog] $*"; }

load_config() {
  local name file saved
  for name in $SETTINGS; do
    if [[ -n "${!name:-}" ]]; then
      saved="ENV_$name"
      printf -v "$saved" '%s' "${!name}"
    fi
  done
  for file in "$CONFIG_DIR/watchdog.conf" "$CONFIG_DIR"/watchdog.d/*.conf; do
    # shellcheck source=/dev/null
    [[ -r "$file" ]] && source "$file"
  done
  for name in $SETTINGS; do
    saved="ENV_$name"
    if [[ -n "${!saved:-}" ]]; then printf -v "$name" '%s' "${!saved}"; fi
  done

  # A bad value must not disable the cost guard, so fall back to the default.
  whole_number IDLE_TIMEOUT_MINUTES 30
  whole_number IDLE_STARTUP_GRACE_MINUTES 15
  whole_number IDLE_CHECK_INTERVAL_SECONDS 60
  whole_number IDLE_WARN_BEFORE_MINUTES 5
  whole_number PTY_IDLE_WINDOW_SECONDS 120
  ((IDLE_CHECK_INTERVAL_SECONDS > 0)) || IDLE_CHECK_INTERVAL_SECONDS=60
  : "${CPU_ACTIVE_THRESHOLD_PERCENT:=2.0}" "${KEEPALIVE_FILE:=/tmp/sandbox-keepalive-until}"
  : "${CHECK_VSCODE_EXTENSION_HOST:=true}" "${CHECK_ECS_EXEC_SESSION:=true}" "${WATCHED_PROCESS_REGEX:=opencode}"
}

whole_number() {
  if [[ ! "${!1:-}" =~ ^[0-9]{1,6}$ ]]; then
    log "Invalid $1='${!1:-}', using $2"
    printf -v "$1" '%s' "$2"
  else
    printf -v "$1" '%s' "$((10#${!1}))"
  fi
}

# Total CPU time used so far, in microseconds.
cpu_usage_usec() {
  if [[ -r "$CGROUP_ROOT/cpu.stat" ]] && grep -q '^usage_usec' "$CGROUP_ROOT/cpu.stat"; then
    awk '$1 == "usage_usec" { print $2 }' "$CGROUP_ROOT/cpu.stat"
  elif [[ -r "$CGROUP_ROOT/cpuacct/cpuacct.usage" ]]; then
    awk '{ printf "%.0f\n", $1 / 1000 }' "$CGROUP_ROOT/cpuacct/cpuacct.usage"
  elif [[ -r "$PROC_STAT" ]]; then
    awk '$1 == "cpu" { printf "%.0f\n", ($2 + $3 + $4 + $7 + $8 + $9) * 10000 }' "$PROC_STAT"
  else
    echo 0
  fi
}

cpu_count="$(nproc 2>/dev/null || echo 1)"
last_cpu_usec=0
last_cpu_time=0
cpu_percent=0
sample_cpu() {
  local now usec
  now="$(date +%s)"
  usec="$(cpu_usage_usec)"
  cpu_percent="$(awk -v used="$((usec - last_cpu_usec))" -v secs="$((now - last_cpu_time))" -v cpus="$cpu_count" \
    'BEGIN { if (secs <= 0) secs = 1; printf "%.2f", used / (secs * 1000000 * cpus) * 100 }')"
  last_cpu_usec="$usec"
  last_cpu_time="$now"
}

# Prints the reason if a process shows activity. The program name is the basename of argv[0], or of
# the script when argv[0] is an interpreter.
active_process() {
  local processes
  processes="$(ps -wweo args=)" # Taken before awk starts, whose own arguments contain these patterns.
  awk -v watched="^(${WATCHED_PROCESS_REGEX})\$" \
    -v vscode="$CHECK_VSCODE_EXTENSION_HOST" -v ecs_exec="$CHECK_ECS_EXEC_SESSION" '
    function base(path) { sub(/^.*\//, "", path); return path }
    found { next }
    vscode == "true" && $1 ~ /\/node$/ && /--type=extensionHost/ { found = "VS Code session"; next }
    ecs_exec == "true" && base($1) ~ /^ssm-session-worker/ { found = "ECS Exec session"; next }
    $1 ~ /\/\.vscode(-server)?\// { next }
    base($1) == "opencode" && / serve / && / --service/ { next }
    {
      name = base($1)
      script = (name ~ /^(bash|sh|dash|node|python[0-9.]*)$/) ? base($2) : ""
      if (name ~ watched) found = "process " name
      else if (script != "" && script ~ watched) found = "process " script
    }
    END { if (found) print found }' <<<"$processes"
}

last_notice=0
active_terminal() {
  local now pts stamp newest=0
  now="$(date +%s)"
  for pts in "$PTS_ROOT"/[0-9]*; do
    [[ -e "$pts" ]] || continue
    # shellcheck disable=SC2046 # two integers
    for stamp in $(stat -c '%X %Y' "$pts" 2>/dev/null || stat -f '%a %m' "$pts" 2>/dev/null); do
      ((stamp > newest)) && newest="$stamp"
    done
  done
  # Our own warning also touches the terminals and must not count as activity.
  ((newest > last_notice + 1 && now - newest <= PTY_IDLE_WINDOW_SECONDS))
}

# Sets $reason and returns 0 if anything is active.
reason=""
is_active() {
  local until=0
  sample_cpu # Always sample, so the next interval has a fresh baseline.
  [[ -r "$KEEPALIVE_FILE" ]] && read -r until <"$KEEPALIVE_FILE"
  if [[ "$until" =~ ^[0-9]+$ ]] && ((until > $(date +%s))); then
    reason="keepalive"
    return 0
  fi
  reason="$(active_process)"
  [[ -n "$reason" ]] && return 0
  if awk -v used="$cpu_percent" -v limit="$CPU_ACTIVE_THRESHOLD_PERCENT" 'BEGIN { exit !(used + 0 > limit + 0) }'; then
    reason="CPU at ${cpu_percent}%"
    return 0
  fi
  if active_terminal; then
    reason="terminal activity"
    return 0
  fi
  return 1
}

unsaved_work() {
  local git_dir repo
  find "$WORKSPACE" -maxdepth 5 -name .git -prune 2>/dev/null | while read -r git_dir; do
    repo="$(dirname "$git_dir")"
    if [[ -n "$(git -C "$repo" status --porcelain 2>/dev/null | head -n 1)" ]]; then
      echo "  $repo: uncommitted changes"
    fi
    if [[ -n "$(git -C "$repo" log --branches --not --remotes --oneline -n 1 2>/dev/null)" ]]; then
      echo "  $repo: commits that are not pushed"
    fi
  done
}

notify() {
  local pts
  log "$1"
  for pts in "$PTS_ROOT"/[0-9]*; do
    [[ -w "$pts" ]] && printf '\r\n*** %s\r\n' "$1" >>"$pts" 2>/dev/null
  done
  last_notice="$(date +%s)"
}

warn() {
  local work
  work="$(unsaved_work)"
  notify "Sandbox is idle and stops in about $(((IDLE_TIMEOUT_MINUTES * 60 - idle_seconds + 59) / 60)) min. Run 'keepalive 2h' to keep it.${work:+ THIS WORK WILL BE LOST:
$work}"
}

target_alive() { kill -0 "$target_pid" 2>/dev/null; }

shut_down() {
  notify "No activity for $((idle_seconds / 60)) minutes. Stopping the sandbox."
  : >"$SHUTDOWN_MARKER"
  kill -TERM "$target_pid" 2>/dev/null
  local _
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    target_alive || return 0
    sleep 1
  done
  kill -KILL "$target_pid" 2>/dev/null
  return 0
}

load_config
if ((IDLE_TIMEOUT_MINUTES == 0)); then
  log "Disabled (IDLE_TIMEOUT_MINUTES=0). This sandbox will not stop by itself."
  exit 0
fi
log "Stopping after ${IDLE_TIMEOUT_MINUTES} idle minutes, following a ${IDLE_STARTUP_GRACE_MINUTES} minute grace period."

sleep "$((IDLE_STARTUP_GRACE_MINUTES * 60))"
sample_cpu
idle_seconds=0
warned=false
last_check="$(date +%s)"
while sleep "$IDLE_CHECK_INTERVAL_SECONDS"; do
  target_alive || exit 0
  now="$(date +%s)"
  if is_active; then
    if ((idle_seconds > 0)); then log "Active again ($reason)."; fi
    idle_seconds=0
    warned=false
  else
    idle_seconds=$((idle_seconds + now - last_check))
    if ((idle_seconds >= IDLE_TIMEOUT_MINUTES * 60)); then
      shut_down
      exit 0
    fi
    if [[ "$warned" == false ]] && ((idle_seconds >= (IDLE_TIMEOUT_MINUTES - IDLE_WARN_BEFORE_MINUTES) * 60)); then
      warn
      warned=true
    fi
  fi
  last_check="$now"
done
