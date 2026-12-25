import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { root } from './shell';

const windows = process.platform === 'win32';
const installed = (shell: string) => spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).status === 0;
// Windows PowerShell 5.1 is "powershell", version 7 and later is "pwsh".
const shells = ['powershell', 'pwsh'].filter(installed);
if (process.env.REQUIRE_POWERSHELL && shells.length < (windows ? 2 : 1)) throw new Error(`Only found: ${shells.join() || 'none'}`);

type Reply = { match: string; out?: unknown; err?: string; status?: number };
type Call = string[];

/**
 * Stands in for the AWS CLI. It has to be a real executable, because PowerShell passes arguments to
 * those differently than to scripts: on Windows it is a copy of node.exe that preloads this code.
 */
const STUB = `
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(${windows ? 1 : 2});
${windows ? "args[0] = path.basename(args[0] ?? ''); // Node resolves it as a script path" : ''}
fs.appendFileSync(process.env.T + '/calls', JSON.stringify(args) + '\\n');
const reply = JSON.parse(fs.readFileSync(process.env.T + '/replies.json', 'utf8')).find((r) => args.join(' ').includes(r.match));
if (!reply) { fs.writeSync(2, 'unexpected: ' + args.join(' ')); process.exit(99); }
if (reply.err) fs.writeSync(2, reply.err + '\\n');
if (reply.out !== undefined) fs.writeSync(1, (typeof reply.out === 'string' ? reply.out : JSON.stringify(reply.out, null, 2)) + '\\n');
process.exit(reply.status ?? 0);
`;

const task = (id: string) => ({
  taskArn: `arn:t/c/${id}`, taskDefinitionArn: 'arn:td/opencode-sandbox-base:1', lastStatus: 'RUNNING', startedAt: 'now',
});
const outputs = Object.entries({
  ClusterName: 'c', PublicSubnetIds: 'subnet-1,subnet-2', SecurityGroupId: 'sg-1', LogGroupName: '/ecs/x',
  TaskDefinitionArns: '{"wails3":"arn:wails3:1","base":"arn:base:1"}',
}).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }));
const prompt = 'To grant access to the server, please log into https://github.com/login/device and use code ABCD-1234';
const ready = 'Open this link in your browser https://vscode.dev/tunnel/dev/workspace';

describe.skipIf(shells.length === 0).each(shells)('PowerShell scripts in %s', (shell) => {
  // The space checks that paths are quoted.
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'sandbox test-'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'stub.cjs'), STUB);
    if (windows) copyFileSync(process.execPath, join(dir, 'bin/aws.exe'));
    else writeFileSync(join(dir, 'bin/aws'), `#!/bin/sh\nexec '${process.execPath}' "$T/stub.cjs" "$@"\n`, { mode: 0o755 });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => writeFileSync(join(dir, 'calls'), ''));

  const aws = (running: string[], extra: Reply[] = []) =>
    writeFileSync(join(dir, 'replies.json'), JSON.stringify([
      ...extra,
      { match: 'sts get-caller-identity', out: '123456789012' },
      { match: 'describe-stacks', out: outputs },
      { match: 'ecs list-tasks', out: { taskArns: running.map((id) => `arn:t/c/${id}`) } },
      { match: 'tasks[0].lastStatus', out: 'RUNNING' },
      { match: 'ecs describe-tasks', out: { tasks: running.map(task) } },
      { match: 'ecs run-task', out: { tasks: [{ taskArn: 'arn:t/c/new1' }], failures: [] } },
      {
        match: 'ecs describe-task-definition',
        out: { taskDefinition: { containerDefinitions: [{ environment: [{ name: 'TUNNEL_NAME', value: 'opencode-sand-wails3' }] }] } },
      },
      { match: 'ecs wait' },
      { match: 'ecs stop-task', out: {} },
      { match: '--next-token a', out: { events: [{ message: ready }], nextForwardToken: 'b' } },
      { match: 'logs get-log-events', out: { events: [{ message: prompt }], nextForwardToken: 'a' } },
    ] satisfies Reply[]));

  const run = (script: string, args: string[] = [], input = '') => {
    // Windows environment names are case-insensitive, so replace PATH whatever its spelling.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    const result = spawnSync(
      shell,
      ['-NoProfile', '-NonInteractive', ...(windows ? ['-ExecutionPolicy', 'Bypass'] : []), '-File', join(root, 'scripts', script), ...args],
      {
        cwd: dir, encoding: 'utf8', input,
        env: {
          ...env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, T: dir, POLL_SECONDS: '0',
          ...(windows ? { NODE_OPTIONS: `--require "${join(dir, 'stub.cjs').replaceAll('\\', '/')}"` } : {}),
        },
      },
    );
    return { status: result.status, output: (result.stdout + result.stderr).replaceAll('\r\n', '\n') };
  };
  const calls = (command = ''): Call[] =>
    readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Call)
      .filter((call) => call.join(' ').startsWith(command));
  const option = (call: Call | undefined, name: string) => call?.[call.indexOf(name) + 1] ?? '';

  it('starts a sandbox and shows the login code', () => {
    aws([]);
    const result = run('start-sandbox.ps1', ['-Workflow', 'WAILS3', '-IdleTimeout', '60', '-Profile', 'my profile']);
    expect(result.output).toContain('2. Enter ABCD-1234');
    expect(result.output).toContain("Tunnel 'opencode-sand-wails3' is ready");
    expect(result.output).not.toContain('keeps running');
    expect(result.status).toBe(0);
    const [start] = calls('ecs run-task');
    expect(JSON.parse(option(start, '--network-configuration'))).toEqual({
      awsvpcConfiguration: { subnets: ['subnet-1', 'subnet-2'], securityGroups: ['sg-1'], assignPublicIp: 'ENABLED' },
    });
    expect(JSON.parse(option(start, '--overrides'))).toEqual({
      containerOverrides: [{
        name: 'sandbox',
        environment: [{ name: 'TUNNEL_NAME', value: 'opencode-sand-wails3' }, { name: 'IDLE_TIMEOUT_MINUTES', value: '60' }],
      }],
    });
    expect(option(calls('logs')[0], '--log-stream-name')).toBe('wails3/sandbox/new1');
    for (const call of calls()) {
      expect(option(call, '--region')).toBe('eu-north-1');
      expect(option(call, '--profile')).toBe('my profile');
    }
  });

  it('keeps polling while the log is missing or empty, without using the empty page token', () => {
    aws([], [{ match: 'logs get-log-events', err: 'ResourceNotFoundException', status: 254 }]);
    const missing = run('start-sandbox.ps1');
    expect(missing.output).toContain('no login prompt yet');
    expect(missing.output).not.toContain('ResourceNotFound');
    expect(missing.status).toBe(1);
    writeFileSync(join(dir, 'calls'), '');
    aws([], [{ match: 'logs get-log-events', out: { events: [], nextForwardToken: 'skips' } }]);
    expect(run('start-sandbox.ps1').status).toBe(1);
    expect(calls('logs').length).toBe(60);
    expect(calls('logs').flat()).not.toContain('--next-token');
  }, 120_000);

  it('explains a sandbox that fails to start', () => {
    aws(['new1'], [{ match: 'ecs wait', status: 255 }]);
    const result = run('start-sandbox.ps1', ['-Force']);
    expect(result.status).toBe(1);
    expect(result.output).toContain('did not reach RUNNING');
    aws([], [{ match: 'ecs run-task', out: { tasks: [], failures: [{ reason: 'RESOURCE:CPU' }] } }]);
    expect(run('start-sandbox.ps1').output).toContain('RESOURCE:CPU');
  });

  it('does not start a duplicate unless forced', () => {
    aws(['old1']);
    const refused = run('start-sandbox.ps1');
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('old1\topencode-sandbox-base\tRUNNING');
    expect(calls('ecs run-task')).toHaveLength(0);
    expect(run('start-sandbox.ps1', ['-Force']).status).toBe(0);
  });

  it('lists workflows and rejects bad input', () => {
    aws([]);
    expect(run('start-sandbox.ps1', ['-ListWorkflows']).output).toBe('base\nwails3\n');
    expect(run('start-sandbox.ps1', ['-Workflow', 'nope']).output).toContain('Available: base, wails3');
    expect(run('start-sandbox.ps1', ['-Name', 'x'.repeat(21)]).output).toContain('1-20 letters');
    expect(run('start-sandbox.ps1', ['-Nope', 'x']).status).not.toBe(0);
    aws([], [{ match: 'sts get-caller-identity', err: 'expired', status: 255 }]);
    const expired = run('start-sandbox.ps1');
    expect(expired.output).toContain('no valid AWS credentials');
    expect(expired.status).toBe(1);
  });

  it('stops the only task, and asks when there are several', () => {
    aws(['one']);
    expect(run('stop-sandbox.ps1').output).toContain('STOPPED');
    aws(['one', 'two']);
    writeFileSync(join(dir, 'calls'), '');
    expect(run('stop-sandbox.ps1').status).toBe(1);
    expect(calls('ecs stop-task')).toHaveLength(0);
    expect(run('stop-sandbox.ps1', ['-TaskId', 'two']).status).toBe(0);
    expect(calls('ecs stop-task').map((call) => option(call, '--task'))).toEqual(['two']);
    expect(run('stop-sandbox.ps1', ['-All']).status).toBe(0);
    expect(calls('ecs stop-task')).toHaveLength(3);
    expect(calls('ecs wait').at(-1)).toEqual(expect.arrayContaining(['one', 'two']));
    aws([]);
    expect(run('stop-sandbox.ps1').output).toContain('No sandbox is running');
  });

  const noUser = { match: 'iam get-user', err: 'An error occurred (NoSuchEntity)', status: 254 };
  const iam: Reply[] = [
    noUser,
    { match: 'iam create-user', out: {} },
    { match: 'iam put-user-policy' },
    { match: 'iam list-access-keys', out: '0' },
    { match: 'iam create-access-key', out: { AccessKey: { AccessKeyId: 'AKIAEXAMPLE', SecretAccessKey: 'example-secret' } } },
  ];

  it('creates the CI user and prints the key once', () => {
    aws([], iam);
    const result = run('create-gha-iam-user.ps1');
    expect(result.status).toBe(0);
    expect(result.output.match(/example-secret/g)).toHaveLength(1);
    expect(calls('iam create-user')[0]).toContain('Key=Project,Value=opencode-sandbox');
    expect(JSON.stringify(calls())).not.toContain('example-secret');
  });

  // The Bash script needs jq and a Unix shell.
  it.skipIf(windows)('gives the CI user the same policy as the Bash script', () => {
    aws([], iam);
    expect(run('create-gha-iam-user.ps1').status).toBe(0);
    const bash = spawnSync('/bin/bash', [join(root, 'scripts/create-gha-iam-user.sh')], {
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, T: dir },
    });
    expect(bash.status).toBe(0);
    const policies = calls('iam put-user-policy').map((call) => JSON.parse(option(call, '--policy-document')));
    expect(policies).toHaveLength(2);
    expect(policies[0]).toEqual(policies[1]);
  });

  it('reports IAM errors and the two-key limit', () => {
    aws([], [{ ...noUser, err: 'An error occurred (AccessDenied)' }, ...iam]);
    const denied = run('create-gha-iam-user.ps1');
    expect(denied.status).toBe(1);
    expect(denied.output).toContain('AccessDenied');
    expect(calls('iam create-user')).toHaveLength(0);
    aws([], [{ match: 'iam get-user', out: {} }, { match: 'iam list-access-keys', out: '2' }, ...iam]);
    const limit = run('create-gha-iam-user.ps1');
    expect(limit.status).toBe(1);
    expect(limit.output).toContain('delete-access-key');
    expect(calls('iam create-access-key')).toHaveLength(0);
  });

  it('stores the GitHub tokens without printing them', () => {
    aws([], [{ match: 'put-secret-value', out: {} }]);
    const sandbox = run('set-github-token.ps1', [], 'github_pat_1\n');
    expect(sandbox.status).toBe(0);
    const image = run('set-github-token.ps1', ['-ImageUserName', 'me'], 'ghp_2\n');
    expect(image.status).toBe(0);
    expect(sandbox.output + image.output).not.toMatch(/github_pat_1|ghp_2/);
    const [first, second] = calls('secretsmanager');
    expect([option(first, '--secret-id'), option(first, '--secret-string')]).toEqual(['opencode-sandbox/github-token', 'github_pat_1']);
    expect(option(second, '--secret-id')).toBe('opencode-sandbox/github-credentials');
    expect(JSON.parse(option(second, '--secret-string'))).toEqual({ username: 'me', password: 'ghp_2' });
    expect(run('set-github-token.ps1', [], '\u0016\n').status).toBe(1);
    expect(calls('secretsmanager')).toHaveLength(2);
  });
});
