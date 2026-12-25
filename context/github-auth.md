# GitHub authentication

`gh` and `git` over HTTPS are already authenticated through `GH_TOKEN`, which comes from the AWS Secrets Manager secret `<projectName>/github-token`.

- Check: `gh auth status`. Clone: `gh repo clone <owner>/<repo>`. Open a PR: `gh pr create`.
- The token only reaches selected repositories, for code and pull requests. "Not found" or 403 usually means a repository or permission was not granted: tell the user which one, and do not look for other credentials.
- If `GH_TOKEN` is missing, the secret still holds its placeholder. Ask the user to store a fine-grained PAT in it with `aws secretsmanager put-secret-value`, from their own machine, and to start a new sandbox. Do not ask for the token in chat.
- **Never print, log, echo or commit `GH_TOKEN` or any other secret.** Do not run `env`, `printenv` or `gh auth token` where the output would show it.
