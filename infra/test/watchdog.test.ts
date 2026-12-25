import { spawn } from 'node:child_process';
import { existsSync, utimesSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { root, Sandbox } from './shell';

const script = `${root}/images/base/scripts/idle-watchdog.sh`;
const start = Math.floor(Date.now() / 1000);
let box: Sandbox;

beforeEach(() => {
  box = new Sandbox();
  // Virtual time: `sleep` advances the clock, and after MAX_TICKS (8) the "tunnel" goes away by itself.
  box.write('clock', `${start}`);
  box.write('ticks', '0');
  box.write('cgroup/cpu.stat', 'usage_usec 0\n');
  box.write('ps.txt', 'code tunnel --name test\nbash /usr/local/bin/idle-watchdog 7\n');
  box.write('pts/0', '');
  utimesSync(box.path('pts/0'), start - 9999, start - 9999);
  box.stub('nproc', 'echo 1');
  box.stub('ps', 'cat "$T/ps.txt"');
  box.stub('date', '[ "$1" = +%s ] && exec cat "$T/clock"; exec /bin/date "$@"');
  box.stub(
    'sleep',
    `echo $(( $(cat "$T/clock") + $1 )) > "$T/clock"
ticks=$(( $(cat "$T/ticks") + 1 )); echo $ticks > "$T/ticks"
echo "usage_usec $(( ticks * \${CPU_PER_TICK:-0} ))" > "$T/cgroup/cpu.stat"
if [ $ticks -ge \${MAX_TICKS:-8} ]; then kill "$TARGET" 2>/dev/null; /bin/sleep 0.2; fi
true`,
  );
});
afterEach(() => box.remove());

async function watch(env: Record<string, string> = {}) {
  const target = spawn('/bin/sleep', ['60']);
  try {
    const result = await box.run('bash', [script, `${target.pid}`], {
      TARGET: `${target.pid}`,
      WATCHDOG_CONFIG_DIR: `${root}/images/base`,
      WATCHDOG_PTS_ROOT: box.path('pts'),
      WATCHDOG_CGROUP_ROOT: box.path('cgroup'),
      WATCHDOG_WORKSPACE: box.path('workspace'),
      IDLE_SHUTDOWN_MARKER: box.path('marker'),
      KEEPALIVE_FILE: box.path('keepalive'),
      IDLE_TIMEOUT_MINUTES: '4',
      IDLE_WARN_BEFORE_MINUTES: '2',
      IDLE_STARTUP_GRACE_MINUTES: '1',
      ...env,
    });
    return { ...result, stopped: existsSync(box.path('marker')), minutes: (Number(box.read('clock')) - start) / 60 };
  } finally {
    target.kill('SIGKILL');
  }
}

describe('idle watchdog', () => {
  it('stops an idle sandbox after grace period plus timeout, with one warning', async () => {
    const result = await watch();
    expect(result).toMatchObject({ status: 0, stopped: true });
    expect(result.minutes).toBeGreaterThanOrEqual(5);
    expect(result.minutes).toBeLessThan(6);
    // The warning is written to the terminal, which must not count as activity.
    expect(result.output.match(/stops in about 2 min/g)).toHaveLength(1);
    expect(box.read('pts/0')).toContain('keepalive 2h');
  });

  it.each([
    ['opencode', 'opencode run fix-it'],
    ['Claude Code', 'claude'],
    ['Antigravity', '/usr/local/bin/agy -p fix-it'],
    ['a build', 'bash /usr/local/bin/cb-docker-build --tag x'],
    ['git by path', '/usr/bin/git clone x'],
    ['npm', 'npm run build'],
    ['VS Code session', '/home/dev/.vscode/cli/servers/Stable-1/server/node /x/bootstrap-fork --type=extensionHost'],
    ['ECS Exec', '/managed-agents/execute-command/ssm-session-worker ecs-execute-command-1'],
  ])('stays up for %s', async (_, process) => {
    box.write('ps.txt', `${process}\n`);
    expect((await watch()).stopped).toBe(false);
  });

  it.each([
    ['the idle OpenCode background server', '/usr/local/bin/opencode serve --service'],
    ['idle VS Code server processes', '/home/dev/.vscode/cli/servers/Stable-1/server/node /x/server-main.js'],
    ['names that only contain a watched name', 'django-admin\nlegit\n/usr/bin/gopher'],
    ['its own awk process', 'awk -v vscode=true vscode == "true" && /--type=extensionHost/ { found = 1 }'],
    ['arguments that mention a watched name', 'tail -f /workspace/git --type=extensionHost'],
  ])('ignores %s', async (_, process) => {
    box.write('ps.txt', `${process}\n`);
    expect((await watch()).stopped).toBe(true);
  });

  // Only meaningful on Linux: macOS truncates the arguments of the awk process.
  it('does not match its own processes in the real process list', async () => {
    box.stub('ps', 'exec /bin/ps "$@"');
    const result = await watch({ WATCHED_PROCESS_REGEX: 'no-such-program' });
    expect(result.stopped).toBe(true);
  });

  it('compares CPU use with the threshold', async () => {
    expect((await watch({ CPU_PER_TICK: `${60e6 * 0.05}` })).stopped).toBe(false);
  });

  it('ignores background CPU use below the threshold', async () => {
    expect((await watch({ CPU_PER_TICK: `${60e6 * 0.01}` })).stopped).toBe(true);
  });

  it('counts recent terminal activity', async () => {
    utimesSync(box.path('pts/0'), start + 180, start + 180);
    const result = await watch({ MAX_TICKS: '20' });
    expect(result.stopped).toBe(true);
    expect(result.minutes).toBeGreaterThan(8);
  });

  it('honours keepalive until it expires', async () => {
    box.write('keepalive', `${start + 5 * 60}`);
    const result = await watch({ MAX_TICKS: '20' });
    expect(result.stopped).toBe(true);
    expect(result.minutes).toBeGreaterThanOrEqual(8);
  });

  it('warns about uncommitted work', async () => {
    box.write('workspace/repo/file', 'x');
    await box.run('git', ['init', '-q', box.path('workspace/repo')]);
    expect((await watch()).output).toContain('uncommitted changes');
  });

  it('can be disabled, but not by an invalid value', async () => {
    expect((await watch({ IDLE_TIMEOUT_MINUTES: '0' })).output).toContain('Disabled');
    expect((await watch({ IDLE_TIMEOUT_MINUTES: 'soon' })).output).toContain("Invalid IDLE_TIMEOUT_MINUTES='soon'");
  });
});

describe('keepalive', () => {
  const keepalive = (arg: string) =>
    box.run('bash', [`${root}/images/base/scripts/keepalive.sh`, arg], { KEEPALIVE_FILE: box.path('keepalive') });

  it.each([
    ['2h', 120],
    ['45m', 45],
    ['1h30m', 90],
    ['08', 8],
  ])('accepts %s', async (arg, minutes) => {
    expect((await keepalive(arg)).status).toBe(0);
    expect(Number(box.read('keepalive')) - start).toBe(minutes * 60);
  });

  it.each(['0', 'forever', '-1', '2d'])('rejects %s', async (arg) => {
    expect((await keepalive(arg)).status).toBe(2);
  });
});
