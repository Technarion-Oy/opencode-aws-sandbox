# GitHub authentication

`gh` and `git` over HTTPS are already logged in with a token from the AWS Secrets Manager secret `<projectName>/github-token`.

- Check: `gh auth status`. Clone: `gh repo clone <owner>/<repo>`. Open a PR: `gh pr create`.
- The token only reaches selected repositories, for code and pull requests. "Not found", 403 or "Bad credentials" usually means a repository or permission was not granted, or the token expired: tell the user which repository or action failed. Do not look for other credentials.
- The user can fix that by storing a new token in the secret from their own machine (`aws secretsmanager put-secret-value`, or `scripts/set-github-token.ps1`). Once they say it is stored, run `refresh-github-token` and retry. No new sandbox is needed. If it still fails, the new token does not cover that repository either.
- If there is no token yet, the secret still holds its placeholder: ask the user to store a fine-grained PAT in it, then run `refresh-github-token`. Do not ask for the token in chat.
- **Never print, log, echo or commit a GitHub token or any other secret.** Do not run `env`, `printenv`, `gh auth token` or `aws secretsmanager get-secret-value` where the output would show it.
