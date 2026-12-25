# Amazon Bedrock

OpenCode calls Bedrock with the ECS task role's short-lived credentials.

- Never ask for, create or configure static AWS access keys.
- The role can only invoke allowlisted models, and run Docker builds. `AccessDenied` is a boundary, not a bug: report the model or action, and do not try to work around it. The allowlist is `bedrockModelArns` in `config/sandbox.config.ts`.
- Tokens cost money. Read the relevant parts of files, keep command output short, and do not paste large logs.
- Suggest a smaller allowlisted model (Haiku, Nova Lite) for simple bulk work, and the default for hard problems.
