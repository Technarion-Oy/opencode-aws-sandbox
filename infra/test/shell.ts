import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '../..');

/** Temporary directory whose bin/ comes first on PATH, for running scripts against stub commands. */
export class Sandbox {
  readonly dir = mkdtempSync(join(tmpdir(), 'sandbox-test-'));

  path = (name: string) => join(this.dir, name);
  read = (name: string) => readFileSync(this.path(name), 'utf8');

  write(name: string, content: string): string {
    mkdirSync(dirname(this.path(name)), { recursive: true });
    writeFileSync(this.path(name), content);
    return this.path(name);
  }

  stub(command: string, body: string): void {
    chmodSync(this.write(`bin/${command}`, `#!/usr/bin/env bash\n${body}\n`), 0o755);
  }

  run(command: string, args: string[] = [], env: Record<string, string> = {}, cwd = this.dir) {
    return new Promise<{ status: number | null; output: string }>((done, reject) => {
      const child = spawn(command, args, {
        cwd,
        env: { HOME: this.dir, LANG: 'C', PATH: `${this.path('bin')}:${process.env.PATH}`, T: this.dir, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (data) => (output += data));
      child.stderr.on('data', (data) => (output += data));
      child.on('error', reject);
      child.on('close', (status) => done({ status, output }));
    });
  }

  remove = () => rmSync(this.dir, { recursive: true, force: true });
}
