# GitHub authentication

`gh` and `git` over HTTPS are already authenticated through `GH_TOKEN`, which comes from the AWS Secrets Manager secret `<projectName>/github-credentials`.

- Check: `gh auth status`. Clone: `gh repo clone <owner>/<repo>`. Open a PR: `gh pr create`.
- If `GH_TOKEN` is missing, the secret still holds its placeholder. Ask the user to store their GitHub username and PAT (scopes `repo`, `read:packages`, `write:packages`) in it with `aws secretsmanager put-secret-value`, from their own machine, and to start a new sandbox. Do not ask for the token in chat.
- **Never print, log, echo or commit `GH_TOKEN` or any other secret.** Do not run `env`, `printenv` or `gh auth token` where the output would show it.
