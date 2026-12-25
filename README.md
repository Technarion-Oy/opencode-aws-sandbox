# OpenCode AWS sandbox

Disposable development containers on AWS Fargate, with [OpenCode](https://opencode.ai) connected to Amazon Bedrock. You connect from VS Code through a Remote Tunnel, so nothing listens for inbound traffic. Sandboxes stop themselves when idle, and the setup costs about $0.40 a month when nothing is running.

[SPEC.md](SPEC.md) has the full design.

> **Nothing on a sandbox's disk survives.** Push your work to GitHub before you stop it or walk away.

## Daily use

You need the AWS CLI, `jq`, AWS credentials, and VS Code with the *Remote - Tunnels* extension.

```bash
./scripts/start-sandbox.sh --workflow wails3 --name dev-wails3
```

Open the printed URL, enter the code, then connect in VS Code: **Remote Explorer > Tunnels > dev-wails3**, and open `/workspace`. In its terminal:

```bash
gh repo clone <owner>/<repo>     # already authenticated
opencode                         # already connected to Bedrock
cb-docker-build --tag test:1     # Docker builds run in CodeBuild
keepalive 2h                     # pause the idle shutdown
```

When you are done:

```bash
./scripts/stop-sandbox.sh
```

Otherwise the sandbox stops after 30 idle minutes. An alert is sent after 6 hours of running, and every sandbox is stopped at 22:00 UTC, **including ones in use**. The AWS account gets an email at 80% and 100% of a $50 monthly budget. That is a warning, not a limit, and AWS cost data can lag by several hours. Run any script with `--help` for its options.

## First-time setup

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
6. Store a GitHub username and classic PAT (scopes `repo`, `read:packages`, `write:packages`; authorize it for the organization if it uses SSO):

   ```bash
   aws secretsmanager put-secret-value --region eu-north-1 \
     --secret-id opencode-sandbox/github-credentials \
     --secret-string '{"username":"<username>","password":"<token>"}'
   ```

   Every sandbox gets this token, so everything run in a sandbox can use it. Give it no more access than needed.
7. Run the **Bake images** workflow.
8. Make sure the account can use the Anthropic models in Bedrock. An administrator may need to accept the terms or submit the use-case form in the Bedrock console first.

After that, pushes to `main` deploy and bake whatever changed. Deploying from your own machine works too, but export `ALERT_EMAIL` first or the email subscription is removed.

## Changing things

**Add a workflow.** Create `images/workflows/<name>/Dockerfile` (start from `wails3`), optionally with `context/*.md` for OpenCode and `watchdog.d/*.conf` for extra programs that count as activity. Register it in `config/sandbox.config.ts` and push.

**Change models.** Switch with `/models` in OpenCode, or set `defaultModel`. Every Bedrock model is allowed; to restrict that, list specific ARNs in `bedrockModelArns`. Model IDs starting with `eu.` keep requests in EU regions, while `global.` ones can be processed anywhere. Some models, such as Claude Fable 5.2 and Opus 5.6, only work after the account's Bedrock data retention mode is set to `aws_review`.

**Update tools.** OpenCode, Go, Node.js, pnpm and Wails versions are pinned in the Dockerfiles. Everything else is updated by running **Bake images** with `no_cache`.

## Development

```bash
npm ci
npm run check    # typecheck, tests, cdk synth; needs no AWS credentials
```

| Path | Contents |
| :--- | :--- |
| `config/` | The one configuration file |
| `infra/` | CDK stacks, Lambdas and tests |
| `images/` | Base and workflow images |
| `context/` | Instructions for OpenCode, baked into the base image |
| `scripts/` | Start, stop and setup scripts |

## Troubleshooting

- **The image cannot be pulled:** the secret still has its placeholder, the token lacks `read:packages`, or no images are baked yet.
- **The tunnel gets another name:** a running sandbox already uses that name. Pass a different `--name`.
- **OpenCode reports `AccessDenied`:** the model is not enabled in the account, or `bedrockModelArns` excludes it.
- **Anything else:** see the log groups `/ecs/opencode-sandbox/sandbox` and `/codebuild/opencode-sandbox/*`.
