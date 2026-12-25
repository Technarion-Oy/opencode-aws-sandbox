# Ways of working

## Ephemeral environment
This container has no persistent storage. It is destroyed when the session ends or goes idle. Only what is pushed to GitHub survives.

- Clone repositories into `/workspace`.
- Work on a branch (`feat/<topic>`, `fix/<topic>`, or `wip/<topic>`), never directly on `main`.
- Commit at each logical checkpoint and push right away: `git push -u origin HEAD`. An unfinished checkpoint on a `wip/` branch is fine.

## Commits and pull requests
- Commit subject: imperative, under 72 characters. Explain why in the body when it is not obvious.
- One topic per pull request. Describe what changed, why, and how it was verified.
- Never force-push shared branches or commit secrets, build output or large binaries.
