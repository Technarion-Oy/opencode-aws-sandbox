# OpenCode AWS sandbox

Disposable development containers on AWS Fargate, with [OpenCode](https://opencode.ai) connected to Amazon Bedrock, plus Claude Code and Google Antigravity for use with your own subscriptions. You connect from VS Code through a Remote Tunnel, so nothing listens for inbound traffic. Sandboxes stop themselves when idle, and the setup costs about $0.80 a month (two stored secrets) when nothing is running.

[SPEC.md](SPEC.md) has the original design. One difference: it uses a single GitHub token, while this setup has two, so that sandboxes only reach selected repositories.

> **Nothing on a sandbox's disk survives.** Push your work to GitHub before you stop it or walk away.

## Daily use

You need the AWS CLI, `jq` (not on Windows), AWS credentials, and VS Code with the *Remote - Tunnels* extension. On Windows, see [Windows](#windows) for the PowerShell commands.

```bash
./scripts/start-sandbox.sh --workflow wails3 --name dev-wails3
```

Workflows: `base`, `wails3` (Go, Wails v3, Node.js), `python` (Python 3.15, uv) and `go` (Go 1.27, golangci-lint, ANTLR 4); `--list-workflows` shows them.

Open the printed URL, enter the code, then connect in VS Code: **Remote Explorer > Tunnels > dev-wails3**, and open `/workspace`. In its terminal:

```bash
gh repo clone <owner>/<repo>     # already authenticated
opencode                         # already connected to Bedrock
claude                           # Claude Code, with your Claude subscription
agy                              # Google Antigravity, with your Google subscription
cb-docker-build --tag test:1     # Docker builds run in CodeBuild
keepalive 2h                     # pause the idle shutdown
```

Claude Code and Antigravity need a login in every new sandbox, because logins are kept on its disk:

- **Claude Code:** run `claude`, choose the subscription login, open the printed URL (press `c` to copy it) in your own browser and paste the code back.
- **Antigravity:** run `agy login --no-browser`, open the printed URL in your own browser and paste the code back. Google Workspace subscriptions alone do not include Antigravity usage.

Anything that runs in the sandbox can read these logins, so only use them with code you trust.

**Agents run without permission prompts.** In the sandbox's terminals, `claude` and `agy` are aliases that add `--dangerously-skip-permissions`, and OpenCode is configured to allow every action. An agent misled by a malicious repository or web page could therefore use the GitHub token, the AWS task role and your logins, so protect `main` on the repositories the token can reach. To get the prompts back, run `command claude` or `command agy`, or edit `permissions` in `~/.config/opencode/opencode.json`.

An open `claude`, `agy` or `opencode` session counts as activity, so exit it to let the sandbox stop.

When you are done:

```bash
./scripts/stop-sandbox.sh
```

Otherwise the sandbox stops after 30 idle minutes. An alert is sent after 6 hours of running, and every sandbox is stopped at 22:00 UTC, **including ones in use**. The AWS account gets an email at 80% and 100% of a $50 monthly budget. That is a warning, not a limit, and AWS cost data can lag by several hours. Run any script with `--help` for its options.

## Windows

The scripts you run yourself also exist for PowerShell, both the built-in Windows PowerShell 5.1 and PowerShell 7. They need [AWS CLI version 2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), but not `jq`, WSL or Git Bash. Deploying or bootstrapping also needs Node.js.

Windows blocks scripts by default. Allow local ones once, for your own user:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

If you downloaded the repository as a ZIP instead of cloning it, also run `Get-ChildItem -Recurse -Filter *.ps1 | Unblock-File` in its folder.

| macOS | Windows |
| :--- | :--- |
| `./scripts/start-sandbox.sh --workflow wails3 --name dev-wails3` | `.\scripts\start-sandbox.ps1 -Workflow wails3 -Name dev-wails3` |
| `./scripts/stop-sandbox.sh` | `.\scripts\stop-sandbox.ps1` |
| `./scripts/create-gha-iam-user.sh` | `.\scripts\create-gha-iam-user.ps1` |
| The `read` and `put-secret-value` commands for the sandbox token | `.\scripts\set-github-token.ps1` |
| The same for the image token | `.\scripts\set-github-token.ps1 -ImageUserName <github-username>` |

Options are written the PowerShell way: `--idle-timeout 60` becomes `-IdleTimeout 60`. For all of them, run `Get-Help .\scripts\start-sandbox.ps1 -Detailed`. Everything inside the sandbox is the same.

## First-time setup

On Windows, use the commands from [Windows](#windows) in steps 3 and 6. In step 2, run `npm ci` and `npx cdk bootstrap ...` as two commands, because Windows PowerShell 5.1 has no `&&`.

1. Review `config/sandbox.config.ts`: region, models, workflows and nightly shutdown.
2. Bootstrap CDK, once per account and region: `npm ci && npx cdk bootstrap aws://<account-id>/eu-north-1`
3. Create the CI user with an AWS admin profile: `./scripts/create-gha-iam-user.sh`. In GitHub, open **Settings > Secrets and variables > Actions > Secrets** and add the three printed values as repository secrets with exactly these names:

   | Secret | Value |
   | :--- | :--- |
   | `AWS_ACCESS_KEY_ID` | The printed access key ID |
   | `AWS_SECRET_ACCESS_KEY` | The printed secret key, shown only once |
   | `AWS_REGION` | `eu-north-1`, the same as `awsRegion` in the config |

4. On the **Variables** tab of the same page, add the repository variable `ALERT_EMAIL`, for the long-running and budget alerts. Without it neither is sent. It is not in the config so that the address stays out of git.
5. Run the **Deploy infrastructure** workflow, then confirm the subscription email from AWS.
6. Create two GitHub tokens and store them in AWS. Run the commands in zsh (on Windows, use `set-github-token.ps1`); they ask for the token without showing it.

   **Sandbox token**, available to everything that runs in a sandbox. Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with an expiry date. As the **resource owner**, pick whoever owns the repositories: the organization, or your own account for personal ones. One token covers one owner; see [Changing things](#changing-things) for switching. Select only the repositories sandboxes should work on, with read and write access to **Contents** and **Pull requests**. Add **Workflows** only if sandboxes should edit GitHub Actions files.

   ```zsh
   read -rs "TOKEN?Sandbox token: " && echo
   aws secretsmanager put-secret-value --region eu-north-1 \
     --secret-id opencode-sandbox/github-token --secret-string "$TOKEN"
   unset TOKEN
   ```

   **Image token**, for pulling and pushing the container images. ghcr.io needs a [classic token with only `write:packages`](https://github.com/settings/tokens/new?scopes=write:packages). Check that `repo` is **not** selected, and authorize the token for the organization if it uses SSO.

   ```zsh
   read -rs "TOKEN?Image token: " && echo
   aws secretsmanager put-secret-value --region eu-north-1 \
     --secret-id opencode-sandbox/github-credentials \
     --secret-string "{\"username\":\"<github-username>\",\"password\":\"$TOKEN\"}"
   unset TOKEN
   ```

   Sandboxes are not given the image token, but code in one could still obtain it through the CodeBuild project behind `cb-docker-build`.
7. Run the **Bake images** workflow.
8. Make sure the account can use the Anthropic models in Bedrock. An administrator may need to accept the terms or submit the use-case form in the Bedrock console first.

After that, pushes to `main` deploy and bake whatever changed. Deploying from your own machine works too, but export `ALERT_EMAIL` first or the email subscription is removed.

## Changing things

**Add a workflow.** Create `images/workflows/<name>/Dockerfile` (start from `wails3`), optionally with `context/*.md` for OpenCode and `watchdog.d/*.conf` for extra programs that count as activity. Register it in `config/sandbox.config.ts` and push.

**Change models.** Switch with `/models` in OpenCode, or set `defaultModel`. Every Bedrock model is allowed; to restrict that, list specific ARNs in `bedrockModelArns`. Model IDs starting with `eu.` keep requests in EU regions, while `global.` ones can be processed anywhere. Some models, such as Claude Fable 5.2 and Opus 5.6, only work after the account's Bedrock data retention mode is set to `aws_review`.

**Change the sandbox's GitHub token.** A fine-grained token covers one owner: your own account or one organization. To work on another owner's repositories, or a different selection, replace the stored token before starting a sandbox:

1. [Create a fine-grained token](https://github.com/settings/personal-access-tokens/new). As the resource owner, pick the account or organization in the repository's URL (`github.com/<owner>/<repo>`). Select only the repositories you need, read and write access to **Contents** and **Pull requests**, and a short expiry.
2. Store it (in zsh; on Windows, run `.\scripts\set-github-token.ps1`):

   ```zsh
   read -rs "TOKEN?Sandbox token: " && echo
   aws secretsmanager put-secret-value --region eu-north-1 \
     --secret-id opencode-sandbox/github-token --secret-string "$TOKEN"
   unset TOKEN
   ```

3. Start a sandbox, or run `refresh-github-token` in a running one. Check with `gh auth status` and `gh repo view <owner>/<repo>`.

If an organization is missing from the owner list, it does not allow fine-grained tokens, or you are not a member. Some organizations must also approve the token before it works. Fine-grained tokens do not cover repositories where you are only an outside collaborator.

A sandbox reads the token when it starts. Running ones keep the old token until someone runs `refresh-github-token` in them, which reads the secret again; agents are told to do that when GitHub refuses access. The secret is shared by everyone using this AWS setup. When you no longer need a token, delete it in GitHub: replacing it in AWS does not revoke it. Leave `opencode-sandbox/github-credentials` alone, as it is only for container images.

**Update tools.** OpenCode, Claude Code, Antigravity, Go, Go tools, ANTLR, Node.js, pnpm, Wails, uv and Python versions are pinned in the Dockerfiles. Everything else is updated by running **Bake images** with `no_cache`.

## Development

```bash
npm ci
npm run check    # typecheck, tests, cdk synth; needs no AWS credentials
```

The tests need macOS or Linux, except `npx vitest run infra/test/powershell.test.ts`. That one is skipped where PowerShell is not installed, and GitHub Actions runs it on Windows. When you change a `.sh` script in `scripts/`, change its `.ps1` version too.

| Path | Contents |
| :--- | :--- |
| `config/` | The one configuration file |
| `infra/` | CDK stacks, Lambdas and tests |
| `images/` | Base and workflow images |
| `context/` | Instructions for the coding agents, baked into the base image |
| `scripts/` | Start, stop and setup scripts, for macOS (`.sh`) and Windows (`.ps1`) |

## Troubleshooting

- **The image cannot be pulled:** `github-credentials` still has its placeholder, its token lacks `write:packages`, or no images are baked yet.
- **`gh` or `git` cannot find a repository:** the sandbox token does not include it, or has expired. Start a new sandbox after replacing the token.
- **The tunnel gets another name:** a running sandbox already uses that name. Pass a different `--name`.
- **OpenCode reports `AccessDenied`:** the model is not enabled in the account, or `bedrockModelArns` excludes it.
- **Anything else:** see the log groups `/ecs/opencode-sandbox/sandbox` and `/codebuild/opencode-sandbox/*`.
