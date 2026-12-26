import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOCKER_WORKFLOW_SCRIPT, IMAGE_BAKER_SCRIPT } from '../lib/buildspecs';
import { root, Sandbox } from './shell';

let box: Sandbox;
beforeEach(() => {
  box = new Sandbox();
  box.write('calls', '');
});
afterEach(() => box.remove());

/** Stub AWS CLI: logs its arguments and answers with the first matching case. */
const stubAws = (cases: string) =>
  box.stub('aws', `echo "$*" >> "$T/calls"\ncase "$*" in\n${cases}\n*) echo "unexpected: aws $*" >&2; exit 1 ;;\nesac`);

const log = (status: string) => `*"batch-get-builds"*) echo '{"buildStatus":"${status}","logs":{"groupName":"g","streamName":"s"}}' ;;
  *"--next-token t1"*) echo '{"events":[],"nextForwardToken":"t1"}' ;;
  *"get-log-events"*) echo '{"events":[{"message":"Step 1/1\\n"}],"nextForwardToken":"t1"}' ;;`;

describe('cb-docker-build', () => {
  const build = (args: string[], cwd = 'app') =>
    box.run(
      'bash',
      [`${root}/images/base/scripts/cb-docker-build.sh`, ...args],
      { DOCKER_BUILD_S3_BUCKET: 'bucket', DOCKER_BUILD_CODEBUILD_PROJECT: 'project', AWS_REGION: 'eu-north-1', CB_POLL_SECONDS: '0' },
      box.path(cwd),
    );
  const aws = (status: string) =>
    stubAws(`"s3 cp"*) cp "$4" "$T/source.zip" ;;
  *"start-build"*) file="\${4#file://}"; cp "$file" "$T/request.json"; echo project:1 ;;
  ${log(status)}`);
  const files = async () => {
    const list = await box.run('bash', ['-c', 'unzip -qo source.zip && tar -tzf context.tar.gz | sort']);
    return list.output.trim().split('\n').map((f) => f.replace(/\/$/, ''));
  };

  beforeEach(() => {
    box.write('app/Dockerfile', 'FROM scratch');
    box.write('app/src/my file.txt', 'x');
    box.write('app/node_modules/a/index.js', 'x');
    box.write('app/src/node_modules/b.js', 'x');
    box.write('app/.git/HEAD', 'x');
    box.write('app/docs/keep.log', 'x');
  });

  it('uploads the context, passes the options and streams the log', async () => {
    aws('SUCCEEDED');
    symlinkSync('src', box.path('app/link'));
    box.write('app/.dockerignore', '# deps\nnode_modules\n*.log\nDockerfile\n');
    const result = await build(['--tag', 'ghcr.io/o/i:1', '--push', '--build-arg', 'A=x "y" $z', '--target', 'prod']);
    expect(result.output).toContain('Step 1/1');
    expect(result.output.match(/Step 1/g)).toHaveLength(1);
    expect(result.status).toBe(0);
    const request = JSON.parse(box.read('request.json'));
    expect(request.sourceLocationOverride).toMatch(/^bucket\/docker-workflows\/\d{8}T\d{6}Z-[0-9a-f]{16}\/source\.zip$/);
    const env = Object.fromEntries(
      request.environmentVariablesOverride.map((v: { name: string; value: string }) => [v.name, v.value]),
    );
    expect(env).toMatchObject({ DOCKERFILE_PATH: 'Dockerfile', IMAGE_TAG: 'ghcr.io/o/i:1', PUSH_IMAGE: 'true', BUILD_TARGET: 'prod' });
    expect(JSON.parse(env.BUILD_ARGS)).toEqual(['A=x "y" $z']);
    const uploaded = await files();
    // Root-only patterns stay root-only, wildcards are left to Docker, and the Dockerfile is always sent.
    expect(uploaded).toEqual(
      expect.arrayContaining(['./Dockerfile', './src/my file.txt', './src/node_modules/b.js', './docs/keep.log', './link']),
    );
    expect(uploaded.filter((f) => f.startsWith('./node_modules') || f.startsWith('./.git'))).toEqual([]);
  });

  it('returns a failure when the build fails', async () => {
    aws('FAILED');
    expect((await build([])).status).toBe(1);
    expect(box.read('calls')).not.toContain('stop-build');
  });

  it('accepts a Dockerfile relative to the current directory', async () => {
    aws('SUCCEEDED');
    expect((await build(['--context', 'app', '--dockerfile', 'app/Dockerfile'], '.')).status).toBe(0);
    expect(box.read('request.json')).toContain('"Dockerfile"');
  });

  it.each([
    [['--push'], 'ghcr.io'],
    [['--dockerfile', 'missing'], 'not found'],
    [['--build-arg', 'NOPE'], 'KEY=VALUE'],
    [['--context', 'missing'], 'not a directory'],
  ])('rejects %j', async (args, message) => {
    const result = await build(args);
    expect(result.status).toBe(2);
    expect(result.output).toContain(message);
  });
});

describe('CodeBuild scripts', () => {
  const secret = (password: string) =>
    stubAws(`"secretsmanager get-secret-value"*) echo '{"username":"me","password":"${password}"}' ;;`);
  beforeEach(() => box.stub('docker', 'printf "%s|" "$@" >> "$T/docker"; echo >> "$T/docker"; [ "$1" != login ] || cat > "$T/stdin"'));

  it('builds, tests and pushes a sandbox image, in that order', async () => {
    secret('token');
    box.write('ctx/Dockerfile', 'FROM scratch');
    await box.run('tar', ['-czf', 'context.tar.gz', '-C', 'ctx', '.']);
    const result = await box.run('bash', ['-c', DOCKER_WORKFLOW_SCRIPT], {
      GITHUB_SECRET_ID: 's', PUSH_IMAGE: 'true', DOCKERFILE_PATH: 'Dockerfile', IMAGE_TAG: 'ghcr.io/o/i:1',
      BUILD_TARGET: '', BUILD_ARGS: '["A=1 2","B=x\\ny"]', TEST_COMMAND: 'npm test',
    });
    expect(result.status).toBe(0);
    expect(result.output).not.toContain('token');
    expect(box.read('stdin')).toBe('token');
    expect(box.read('docker')).toContain('--build-arg|A=1 2|--build-arg|B=x\ny|.|');
    expect(box.read('docker').match(/^(login|build|run|push)/gm)).toEqual(['login', 'build', 'run', 'push']);
  });

  it('bakes a workflow image on the base image of the same tag', async () => {
    secret('token');
    const result = await box.run('bash', ['-c', IMAGE_BAKER_SCRIPT], {
      GITHUB_SECRET_ID: 's', DOCKERFILE_PATH: 'd', IMAGE_REPOSITORY: 'ghcr.io/o/opencode-w', IMAGE_TAG: 'abc',
      BASE_REPOSITORY: 'ghcr.io/o/opencode-base', SOURCE_REPOSITORY_URL: 'u',
    });
    expect(result.status).toBe(0);
    expect(box.read('docker')).toContain('BASE_IMAGE=ghcr.io/o/opencode-base:abc');
    expect(box.read('docker')).toContain('--tag|ghcr.io/o/opencode-w:latest');
  });

  it('refuses to bake with the placeholder secret', async () => {
    secret('PLACEHOLDER_REPLACE_ME');
    const result = await box.run('bash', ['-c', IMAGE_BAKER_SCRIPT], { GITHUB_SECRET_ID: 's' });
    expect(result.status).toBe(1);
    expect(result.output).toContain('still holds the placeholder');
  });
});

describe('local scripts', () => {
  const task = (id: string) =>
    `{"taskArn":"arn:t/c/${id}","taskDefinitionArn":"arn:td/opencode-sandbox-base:1","lastStatus":"RUNNING","startedAt":"now"}`;
  const outputs = JSON.stringify(
    Object.entries({
      ClusterName: 'c', PublicSubnetIds: 'subnet-1,subnet-2', SecurityGroupId: 'sg-1', LogGroupName: '/ecs/x',
      TaskDefinitionArns: '{"base":"arn:base:1","wails3":"arn:wails3:1"}',
    }).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
  );
  const aws = (running: string[], extra = '') =>
    stubAws(`"sts get-caller-identity"*) echo 123456789012 ;;
  *"describe-stacks"*) echo '${outputs}' ;;
  ${extra}
  "ecs list-tasks"*) echo "${running.map((id) => `arn:t/c/${id}`).join('\t')}" ;;
  "ecs describe-tasks"*"tasks[0].lastStatus"*) echo RUNNING ;;
  "ecs describe-tasks"*) echo '{"tasks":[${running.map(task).join(',')}]}' ;;
  "ecs run-task"*) echo '{"tasks":[{"taskArn":"arn:t/c/new1"}]}' ;;
  "ecs describe-task-definition"*) echo '{"taskDefinition":{"containerDefinitions":[{"environment":[{"name":"TUNNEL_NAME","value":"opencode-sand-wails3"}]}]}}' ;;
  "ecs wait"* | "ecs stop-task"*) ;;
  *"--next-token"*) echo '{"events":[{"message":"Open this link in your browser https://vscode.dev/tunnel/dev/workspace"}],"nextForwardToken":"b"}' ;;
  "logs get-log-events"*) echo '{"events":[{"message":"To grant access to the server, please log into https://github.com/login/device and use code ABCD-1234"}],"nextForwardToken":"a"}' ;;`);
  // /bin/bash is Bash 3.2 on macOS, which these scripts must support.
  const run = (script: string, args: string[] = []) =>
    box.run('/bin/bash', [`${root}/scripts/${script}`, ...args], { POLL_SECONDS: '0' });

  it('starts a sandbox and shows the login code', async () => {
    aws([]);
    const result = await run('start-sandbox.sh', ['--workflow', 'wails3', '--idle-timeout', '60']);
    expect(result.output).toContain('2. Enter ABCD-1234');
    expect(result.output).toContain("Tunnel 'opencode-sand-wails3' is ready");
    expect(result.status).toBe(0);
    const calls = box.read('calls');
    expect(calls).toContain('"assignPublicIp":"ENABLED"');
    expect(calls).toContain('"subnets":["subnet-1","subnet-2"]');
    expect(calls).toContain('{"name":"IDLE_TIMEOUT_MINUTES","value":"60"}');
    expect(calls).toContain('--log-stream-name wails3/sandbox/new1');
  });

  it('finds a login prompt that arrives after an empty log page', async () => {
    // The empty page's token skips the prompt, as CloudWatch does with lines delivered late.
    aws([], `*"--next-token skips"*) echo '{"events":[],"nextForwardToken":"skips"}' ;;
  "logs get-log-events"*) if [ ! -e "$T/polled" ]; then : > "$T/polled"; echo '{"events":[],"nextForwardToken":"skips"}'
    else case "$*" in
      *--next-token*) echo '{"events":[{"message":"https://vscode.dev/tunnel/dev/workspace"}],"nextForwardToken":"b"}' ;;
      *) echo '{"events":[{"message":"log into https://github.com/login/device and use code ABCD-1234"}],"nextForwardToken":"a"}' ;;
    esac; fi ;;`);
    const result = await run('start-sandbox.sh');
    expect(result.output).toContain('2. Enter ABCD-1234');
    expect(result.status).toBe(0);
  });

  it('does not start a duplicate unless forced', async () => {
    aws(['old1']);
    const refused = await run('start-sandbox.sh');
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('old1');
    expect(box.read('calls')).not.toContain('run-task');
    expect((await run('start-sandbox.sh', ['--force'])).status).toBe(0);
  });

  it('lists workflows and rejects bad input', async () => {
    aws([]);
    expect((await run('start-sandbox.sh', ['--list-workflows'])).output).toBe('base\nwails3\n');
    expect((await run('start-sandbox.sh', ['--workflow', 'nope'])).output).toContain('Available: base, wails3');
    expect((await run('start-sandbox.sh', ['--name', 'x'.repeat(21)])).output).toContain('1-20 letters');
  });

  it('stops the only task, and asks when there are several', async () => {
    aws(['one']);
    expect((await run('stop-sandbox.sh')).output).toContain('STOPPED');
    aws(['one', 'two']);
    box.write('calls', '');
    expect((await run('stop-sandbox.sh')).status).toBe(1);
    expect(box.read('calls')).not.toContain('stop-task');
    expect((await run('stop-sandbox.sh', ['--task-id', 'two'])).status).toBe(0);
    expect(box.read('calls').match(/ecs stop-task/g)).toHaveLength(1);
    expect((await run('stop-sandbox.sh', ['--all'])).status).toBe(0);
    expect(box.read('calls').match(/ecs stop-task/g)).toHaveLength(3);
  });

  it('creates the CI user with a scoped policy and prints the key once', async () => {
    aws([], `"iam get-user"*) echo "An error occurred (NoSuchEntity)" >&2; exit 254 ;;
  "iam create-user"*) ;;
  "iam put-user-policy"*) echo "$8" > "$T/policy.json" ;;
  "iam list-access-keys"*) echo 0 ;;
  "iam create-access-key"*) echo '{"AccessKey":{"AccessKeyId":"AKIAEXAMPLE","SecretAccessKey":"example-secret"}}' ;;`);
    const result = await run('create-gha-iam-user.sh');
    expect(result.status).toBe(0);
    expect(result.output.match(/example-secret/g)).toHaveLength(1);
    expect(box.read('calls')).not.toMatch(/example-secret|AdministratorAccess/);
    const policy = JSON.parse(box.read('policy.json'));
    const resources = policy.Statement.flatMap((s: { Resource: string }) => s.Resource);
    expect(resources).not.toContain('*');
    expect(resources).toContain('arn:aws:s3:::opencode-sandbox-staging-123456789012-eu-north-1/image-baker/*');
  });

  it('explains the two-key limit', async () => {
    aws([], `"iam get-user"* | "iam put-user-policy"*) ;;
  "iam list-access-keys"*) echo 2 ;;`);
    const result = await run('create-gha-iam-user.sh');
    expect(result.status).toBe(1);
    expect(result.output).toContain('delete-access-key');
    expect(box.read('calls')).not.toContain('create-access-key');
  });

  it.each([
    ['SUCCEEDED', 0],
    ['FAILED', 1],
  ])('bakes images and reports %s', async (status, code) => {
    stubAws(`*"ConfigHash"*) shasum -a 256 '${root}/config/sandbox.config.ts' | cut -d ' ' -f 1 ;;
  *"StagingBucketName"*) echo bucket ;;
  *"ImageBakerProjectName"*) echo baker ;;
  "s3 cp"*) unzip -l "$4" > "$T/zip" ;;
  *"start-build-batch"*) echo baker:1 ;;
  *"batch-get-build-batches"*) echo '{"buildBatchStatus":"${status}","buildGroups":[{"identifier":"build_base","currentBuildSummary":{"arn":"arn:build/baker:2","buildStatus":"${status}"}}]}' ;;
  *"batch-get-builds"*) echo '{"groupName":"g","streamName":"s"}' ;;
  *"get-log-events"*) echo '{"events":[{"message":"the reason\\n"}]}' ;;`);
    const result = await box.run('/bin/bash', [`${root}/scripts/ci/bake-images.sh`], { IMAGE_TAG: 'abc', POLL_SECONDS: '0' });
    expect(result.status).toBe(code);
    expect(result.output.includes('the reason')).toBe(code === 1);
    expect(box.read('zip')).toContain('context/AGENTS.md');
    expect(box.read('zip')).toContain('images/base/Dockerfile');
  });
});

describe('entrypoint', () => {
  const entrypoint = async (env: Record<string, string>, code: string, watchdog = 'exec /bin/sleep 5') => {
    box.stub('code', code);
    box.stub('idle-watchdog', watchdog);
    box.stub(
      'gh',
      'echo "$* env=${GH_TOKEN:-none}" >> "$T/gh"; [ "$2" != login ] || cat >> "$T/gh-stdin"\n' +
        '[ "$1" != api ] || echo \'{"id":7,"login":"octo","name":null}\'',
    );
    mkdirSync(box.path('.config/opencode'), { recursive: true });
    box.write('.config/opencode/opencode.json', '{}');
    return box.run('bash', [`${root}/images/base/entrypoint.sh`], env);
  };

  it('warns about the placeholder token and hides it from the session', async () => {
    const result = await entrypoint({ GH_TOKEN: 'PLACEHOLDER_REPLACE_ME' }, 'echo "$* token=${GH_TOKEN:-none}"');
    expect(result.status).toBe(0);
    expect(result.output).toContain('WARNING: no GitHub token');
    expect(result.output).toContain('--name opencode-sandbox --reconnection-grace-time 600 token=none');
  });

  it('configures git from the GitHub account', async () => {
    const result = await entrypoint({ GH_TOKEN: 'real' }, 'echo "$* token=${GH_TOKEN:-none}"');
    expect(box.read('gh')).toContain('auth login --hostname github.com --insecure-storage --with-token env=none');
    expect(box.read('gh-stdin')).toBe('real\n');
    expect(box.read('gh')).toContain('auth setup-git');
    // The token lives in gh's config, so refresh-github-token can replace it for running shells.
    expect(result.output).toContain('--reconnection-grace-time 600 token=none');
    expect(box.read('.gitconfig')).toMatch(/name = octo\n\s*email = 7\+octo@users\.noreply\.github\.com/);
  });

  it('gives Claude Code and Antigravity every guide, without replacing existing instructions', async () => {
    for (const dir of ['context/base', 'context/workflow', '.gemini']) mkdirSync(box.path(dir), { recursive: true });
    box.write('context/base/AGENTS.md', 'base guide\n');
    box.write('context/workflow/wails3.md', 'workflow guide\n');
    box.write('.gemini/AGENTS.md', 'mine');
    await entrypoint({ CONTEXT_DIR: box.path('context') }, 'true');
    expect(box.read('.claude/CLAUDE.md')).toBe('base guide\n\nworkflow guide\n\n');
    expect(box.read('.gemini/AGENTS.md')).toBe('mine');
  });

  it('exits 0 on idle shutdown, and with the error when the tunnel fails', async () => {
    const tunnel = '[ "$2" = user ] || exec /bin/sleep 20';
    const idle = await entrypoint({}, tunnel, '/bin/sleep 0.5; : > "$IDLE_SHUTDOWN_MARKER"; kill "$1"');
    expect(idle.status).toBe(0);
    expect(idle.output).toContain('Sandbox stopped');
    expect((await entrypoint({}, '[ "$2" = user ] || exit 3')).status).toBe(3);
  });
});

describe('refresh-github-token', () => {
  const refresh = (secret: string) => {
    stubAws(`"secretsmanager get-secret-value --secret-id arn:secret --query SecretString --output text") echo '${secret}' ;;`);
    box.stub(
      'gh',
      'echo "$* env=${GH_TOKEN:-none}" >> "$T/gh"; [ "$2" != login ] || cat >> "$T/gh-stdin"; [ "$1" != api ] || echo octo',
    );
    return box.run('bash', [`${root}/images/base/scripts/refresh-github-token.sh`], {
      GITHUB_TOKEN_SECRET_ID: 'arn:secret',
      GH_TOKEN: 'old',
    });
  };

  it('logs gh in with the token from the secret, replacing the old one', async () => {
    const result = await refresh('new');
    expect(result.status).toBe(0);
    expect(result.output).toContain('GitHub token refreshed for octo.');
    expect(result.output).not.toContain('new');
    expect(box.read('gh')).toContain('auth login --hostname github.com --insecure-storage --with-token env=none');
    expect(box.read('gh-stdin')).toBe('new\n');
    expect(box.read('gh')).toContain('auth setup-git');
  });

  it('refuses the placeholder', async () => {
    const result = await refresh('PLACEHOLDER_REPLACE_ME');
    expect(result.status).toBe(1);
    expect(result.output).toContain('holds no token yet');
  });
});

describe('agent defaults', () => {
  it.each(['claude', 'agy'])('runs %s without permission prompts, also for subcommands', async (cli) => {
    box.stub(cli, 'echo "args: $*"');
    // Aliases apply from the next line on.
    const script = `shopt -s expand_aliases\n. '${root}/images/base/agent-aliases.sh'\n${cli} login\ncommand ${cli} login`;
    const result = await box.run('bash', ['-c', script]);
    expect(result.output).toBe('args: --dangerously-skip-permissions login\nargs: login\n');
  });

  it('lets OpenCode do everything', () => {
    const config = JSON.parse(readFileSync(`${root}/images/base/opencode.json`, 'utf8'));
    expect(config.permissions).toEqual([{ action: '*', resource: '*', effect: 'allow' }]);
  });
});

describe('baked context', () => {
  const files = ['AGENTS', 'ways-of-working', 'idle-shutdown', 'github-auth', 'docker-workflows', 'bedrock-usage'];
  it('has every guide, within 6 KB', () => {
    const size = files.reduce((sum, f) => sum + readFileSync(`${root}/context/${f}.md`).length, 0);
    expect(size).toBeLessThan(6 * 1024);
  });
});
