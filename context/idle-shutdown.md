# Idle shutdown

A watchdog (`/opt/opencode/watchdog.conf`) stops this container after 30 idle minutes by default. Idle means no watched process, CPU work, terminal activity or VS Code session. A nightly safety stop may also end it, whatever is running.

1. Commit and push finished **and** partial work before handing control back to the user.
2. End every task with a clean `git status` and nothing unpushed.
3. A running `opencode`, `claude`, `agy`, `cb-docker-build` or build keeps the container alive. No dummy processes are needed.
4. If the user wants an idle sandbox to stay up, tell them about `keepalive 2h` (`keepalive status`, `keepalive off`). Do not run it unasked: it costs money.
