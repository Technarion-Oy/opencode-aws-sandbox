#!/usr/bin/env bash
# Pauses the idle auto-shutdown for a while.
set -euo pipefail

file="${KEEPALIVE_FILE:-/tmp/sandbox-keepalive-until}"

usage() {
  cat <<'USAGE'
Usage: keepalive <duration>   Keep the sandbox running, e.g. 45m, 2h, 1h30m (plain numbers are minutes)
       keepalive status       Show whether a keep-alive is active
       keepalive off          Return to normal idle shutdown
USAGE
}

format_time() { date -u -d "@$1" '+%Y-%m-%d %H:%M UTC' 2>/dev/null || date -u -r "$1" '+%Y-%m-%d %H:%M UTC'; }

case "${1:-}" in
  '' | -h | --help) usage ;;
  off)
    rm -f "$file"
    echo "Keep-alive cleared."
    ;;
  status)
    until=0
    [[ -r "$file" ]] && read -r until <"$file"
    if [[ "$until" =~ ^[0-9]+$ ]] && ((until > $(date +%s))); then
      echo "Keep-alive active until $(format_time "$until")."
    else
      echo "No active keep-alive."
    fi
    ;;
  *)
    if [[ ! "$1" =~ ^(([0-9]{1,4})h)?(([0-9]{1,5})m?)?$ ]]; then
      echo "keepalive: invalid duration '$1'" >&2
      usage >&2
      exit 2
    fi
    minutes=$((10#${BASH_REMATCH[2]:-0} * 60 + 10#${BASH_REMATCH[4]:-0}))
    if ((minutes == 0)); then
      echo "keepalive: duration must be longer than zero (use 'keepalive off' to clear it)" >&2
      exit 2
    fi
    until=$(($(date +%s) + minutes * 60))
    echo "$until" >"$file"
    echo "Sandbox stays up until at least $(format_time "$until")."
    ;;
esac
