# Docker builds

`docker` and `dockerd` do not work here. **Always** use `cb-docker-build`, which uploads the context to S3, builds it in AWS CodeBuild, streams the log and exits non-zero on failure.

```bash
cb-docker-build --context . --dockerfile Dockerfile --tag ghcr.io/<owner>/<image>:<tag> [--push] \
  [--build-arg KEY=VALUE] [--target <stage>] [--test '<command run in the image>']
```

- Leave out `--push` to only check that the image builds. Push only when the user asked for it.
- `--test 'npm test'` runs a command in the built image, before any push.
- On failure, read the streamed output: the failing Dockerfile step is just above the first `ERROR`.
- Keep `.dockerignore` current so uploads stay small. Build arguments are visible in CodeBuild, so never put secrets in them.
