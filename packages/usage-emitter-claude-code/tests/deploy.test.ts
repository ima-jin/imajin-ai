import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const deploy = resolve(import.meta.dirname, '../../../deploy/claude-code');
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture(helper = 'printf %s "$TEST_TOKEN"') {
  const home = mkdtempSync(resolve(tmpdir(), 'claude-usage-deploy-'));
  homes.push(home);
  mkdirSync(resolve(home, '.local/libexec'), { recursive: true });
  writeFileSync(resolve(home, '.local/libexec/imajin-usage-token'), `#!/bin/sh\n${helper}\n`, { mode: 0o700 });
  const cli = resolve(home, 'test-cli.cjs');
  writeFileSync(cli, 'process.exit(process.env.USAGE_EMIT_TOKEN === process.env.TEST_TOKEN && process.argv.length === 2 ? 0 : 1)');
  const env = {
    PATH: process.env.PATH, HOME: home, KERNEL_URL: 'https://kernel.test',
    USAGE_EMITTER_CLI: cli, TEST_TOKEN: 'non-credential-test-sentinel',
  };
  return { env, run: (overrides = {}) => spawnSync('sh', [resolve(deploy, 'run-usage-emitter.sh')], {
    env: { ...env, ...overrides }, encoding: 'utf8',
  }) };
}

describe('Claude Code user-systemd recipe', () => {
  it('installs a oneshot with a five-minute timer and a bounded writable cursor path', () => {
    const service = readFileSync(resolve(deploy, 'imajin-claude-code-usage.service'), 'utf8');
    const timer = readFileSync(resolve(deploy, 'imajin-claude-code-usage.timer'), 'utf8');
    expect(service).toContain('Type=oneshot');
    expect(service).toContain('ExecStart=%h/.local/libexec/imajin-claude-code-usage');
    expect(service).toContain('EnvironmentFile=%h/.config/imajin/claude-code-usage.env');
    expect(service).toContain('ProtectHome=read-only');
    expect(service).toContain('ReadWritePaths=%h/.claude');
    expect(timer).toContain('OnUnitInactiveSec=5min');
    expect(timer).toContain('Unit=imajin-claude-code-usage.service');
  });

  it('mints on each sweep, passes the token only via env, and logs no token', () => {
    const { run } = fixture();
    for (let sweep = 0; sweep < 2; sweep++) {
      const result = run();
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    }
  });

  it.each(['KERNEL_URL', 'USAGE_EMITTER_CLI'])('refuses missing %s before invoking the CLI', name => {
    const result = fixture().run({ [name]: '' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(name);
  });

  it('fails closed when the fresh-token helper is absent', () => {
    const result = fixture().run({ HOME: '/nonexistent-imajin-test-home' });
    expect(result.status).not.toBe(0);
  });

  it('fails closed on an empty helper response', () => {
    const result = fixture('exit 0').run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Usage token helper returned no token');
  });

  it('does not invoke the CLI with a failed helper result', () => {
    const result = fixture('exit 9').run();
    expect(result.status).toBe(9);
    expect(result.stdout).toBe('');
  });
});
