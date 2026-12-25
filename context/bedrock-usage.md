# Amazon Bedrock

OpenCode calls Bedrock with the ECS task role's short-lived credentials. Claude Code and Antigravity use the user's own subscriptions instead.

- Never ask for, create or configure static AWS access keys.
- The role can invoke Bedrock models and run Docker builds, nothing else. On `AccessDenied`, report the model or action and do not try to work around it. A model may first need to be enabled in the AWS account by an administrator.
- `eu.` model IDs keep requests in EU regions; `global.` ones may not. Never switch to a `global.` model without asking the user.
- Tokens cost money. Read the relevant parts of files, keep command output short, and do not paste large logs.
- Suggest a smaller model (Haiku, Nova Lite) for simple bulk work, and the default for hard problems.
