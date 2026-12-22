import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const fixtures = [];
afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const outer = mkdtempSync(join(tmpdir(), 'deploy-lockfile-'));
  fixtures.push(outer);
  const root = join(outer, 'app');
  for (const dir of [root, join(root, '.next'), join(root, 'node_modules'), join(outer, 'bin')]) {
    mkdirSync(dir);
  }
  writeFileSync(join(root, 'package.json'), '{"name":"fixture","scripts":{"build":"next build"}}');
  writeFileSync(join(root, 'package-lock.json'), '{}');
  writeFileSync(join(root, '.env.local'), 'PUBLIC_SETTING=fixture');
  writeFileSync(join(root, '.next/BUILD_ID'), 'previous-build');
  writeFileSync(join(root, '.next/.deploy-sha'), 'deployed');
  writeFileSync(join(root, 'node_modules/version'), 'previous-dependencies');
  // Fake git validates which deployed SHA is compared, not just the exit code.
  const scripts = {
    git: `case "$*" in
      "rev-parse HEAD") printf 'current\\n' ;;
      "cat-file -e deployed^{commit}") exit "\${HISTORY_STATUS:-0}" ;;
      "diff --quiet deployed current -- package.json package-lock.json") exit "\${DIFF_STATUS:-1}" ;;
      *) printf 'unexpected git: %s\\n' "$*" >&2; exit 90 ;;
    esac`,
    npm: `printf 'npm %s\\n' "$*" >> "$CALLS"
      test "$(cat "$LIVE/.next/BUILD_ID")" = previous-build || exit 91
      if [[ "\${EXPECT_NO_MODULES:-0}" != 1 ]]; then
        test "$(cat "$LIVE/node_modules/version")" = previous-dependencies || exit 92
      fi
      test "$(cat .env.local)" = PUBLIC_SETTING=fixture || exit 96
      case "$1" in
        ci) mkdir -p node_modules; printf new-dependencies > node_modules/version
            exit "\${INSTALL_STATUS:-0}" ;;
        run) mkdir -p .next
             if [[ "\${NO_BUILD_ID:-0}" != 1 ]]; then printf new-build > .next/BUILD_ID; fi
             exit "\${BUILD_STATUS:-0}" ;;
        *) exit 93 ;;
      esac`,
    pm2: `printf 'pm2 %s\\n' "$*" >> "$CALLS"
      test "$(cat .next/BUILD_ID)" = new-build || exit 94
      exit "\${RESTART_STATUS:-0}"`,
    curl: `printf 'alert\\n' >> "$CALLS"; exit "\${WEBHOOK_STATUS:-0}"`,
    pnpm: `printf 'pnpm %s\\n' "$*" >> "$CALLS"
      test "$(cat "$LIVE/.next/BUILD_ID")" = previous-build || exit 95
      mkdir -p .next; printf new-build > .next/BUILD_ID
      exit "\${BUILD_STATUS:-0}"`,
  };
  for (const [tool, script] of Object.entries(scripts)) {
    writeFileSync(join(outer, 'bin', tool), `#!/bin/bash\nset -eu\n${script}\n`, { mode: 0o755 });
  }
  const calls = join(outer, 'calls');
  writeFileSync(calls, '');
  return {
    outer, root, calls,
    env: {
      ...process.env,
      PATH: `${outer}/bin:${process.env.PATH}`,
      CALLS: calls, LIVE: root,
      HOME: outer,
      PM2_ALERT_WEBHOOK_FILE: join(outer, 'no-webhook'),
      RESTART_ALERT_WEBHOOK: '', STATUS_ALERT_WEBHOOK: '',
    },
  };
}

function run(f, env = {}, args = [f.root, 'dev-fixture']) {
  return spawnSync('bash', [join(ROOT, 'scripts/deploy-standalone-dev.sh'), ...args], {
    cwd: f.outer, env: { ...f.env, ...env }, encoding: 'utf8',
  });
}

function unchanged(f) {
  expect(readFileSync(join(f.root, '.next/BUILD_ID'), 'utf8')).toBe('previous-build');
  expect(readFileSync(join(f.root, '.next/.deploy-sha'), 'utf8')).toBe('deployed');
  expect(readFileSync(join(f.root, 'node_modules/version'), 'utf8')).toBe('previous-dependencies');
  expect(readFileSync(f.calls, 'utf8')).not.toContain('pm2 ');
  expect(readdirSync(f.outer).some(name => name.startsWith('.app.deploy.'))).toBe(false);
}

describe('standalone npm dev deploy (#3730)', () => {
  it('installs on deployed-to-target lockfile changes, builds, promotes, restarts, then stamps', () => {
    const f = fixture();
    const result = run(f);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(f.calls, 'utf8').trim().split('\n')).toEqual([
      'npm ci --ignore-scripts --include=dev', 'npm run build', 'pm2 restart dev-fixture --update-env',
    ]);
    expect(readFileSync(join(f.root, '.next/.deploy-sha'), 'utf8')).toBe('current\n');
    expect(readFileSync(join(f.root, 'node_modules/version'), 'utf8')).toBe('new-dependencies');
    const backup = readdirSync(f.outer).find(name => name.startsWith('.app.previous.'));
    expect(readFileSync(join(f.outer, backup, '.next/BUILD_ID'), 'utf8')).toBe('previous-build');
  });

  it('does not reinstall unchanged dependency inputs and keeps dependency versions paired', () => {
    const f = fixture();
    expect(run(f, { DIFF_STATUS: '0' }).status).toBe(0);
    expect(readFileSync(f.calls, 'utf8')).not.toContain('npm ci');
    expect(readFileSync(join(f.root, 'node_modules/version'), 'utf8')).toBe('previous-dependencies');
  });

  it.each(['missing baseline', 'pruned history', 'diff error', 'missing modules'])('installs safely on %s', scenario => {
    const f = fixture();
    const env = { DIFF_STATUS: '0' };
    if (scenario === 'missing baseline') rmSync(join(f.root, '.next/.deploy-sha'));
    if (scenario === 'pruned history') env.HISTORY_STATUS = '128';
    if (scenario === 'diff error') env.DIFF_STATUS = '128';
    if (scenario === 'missing modules') {
      rmSync(join(f.root, 'node_modules'), { recursive: true });
      env.EXPECT_NO_MODULES = '1';
    }
    expect(run(f, env).status).toBe(0);
    expect(readFileSync(f.calls, 'utf8')).toContain('npm ci');
  });

  it.each([
    { INSTALL_STATUS: '1' },
    { BUILD_STATUS: '1' },
    { NO_BUILD_ID: '1' },
  ])('leaves old dependencies/build/process and SHA intact on failure: %j', env => {
    const f = fixture();
    const result = run(f, env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('::error title=Dev deploy failed::');
    unchanged(f);
  });

  it.each(['pnpm-lock.yaml', 'yarn.lock', 'npm-shrinkwrap.json'])('refuses untracked foreign %s before npm or pm2', lock => {
    const f = fixture();
    writeFileSync(join(f.root, lock), '');
    const result = run(f);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`Foreign lockfile ${lock}`);
    expect(readFileSync(f.calls, 'utf8')).toBe('');
    unchanged(f);
  });

  it('refuses a dangling foreign lock symlink', () => {
    const f = fixture();
    symlinkSync('missing', join(f.root, 'pnpm-lock.yaml'));
    expect(run(f).stderr).toContain('Foreign lockfile pnpm-lock.yaml');
    unchanged(f);
  });

  it('reports foreign locks on the existing pm2 alert channel, even when delivery fails', () => {
    const f = fixture();
    writeFileSync(join(f.outer, 'webhook'), 'https://example.invalid/fixture');
    writeFileSync(join(f.root, 'yarn.lock'), '');
    const result = run(f, { PM2_ALERT_WEBHOOK_FILE: join(f.outer, 'webhook'), WEBHOOK_STATUS: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('webhook delivery failed');
    expect(readFileSync(f.calls, 'utf8')).toBe('alert\n');
    unchanged(f);
  });

  it('rejects missing npm lockfile, bad arguments and production targets', () => {
    const f = fixture();
    rmSync(join(f.root, 'package-lock.json'));
    expect(run(f).stderr).toContain('Missing package-lock.json');
    for (const args of [[], [f.root], [f.root, 'prod-fixture'], [f.root, 'dev-fixture', 'extra']]) {
      expect(run(f, {}, args).status).toBe(2);
    }
    unchanged(f);
  });

  it('never stamps a deployment whose pm2 restart fails', () => {
    const f = fixture();
    const result = run(f, { RESTART_STATUS: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('restart failed');
    expect(existsSync(join(f.root, '.next/.deploy-sha'))).toBe(false);
  });
});

describe('pnpm/yarn install-root guards', () => {
  it.each(['pnpm', 'yarn'])('accepts %s alone; rejects reverse npm/other-manager locks', manager => {
    const f = fixture();
    rmSync(join(f.root, 'package-lock.json'));
    const own = manager === 'pnpm' ? 'pnpm-lock.yaml' : 'yarn.lock';
    writeFileSync(join(f.root, own), '');
    // Neither an ancestor's lock nor retained/nested app locks are install roots.
    writeFileSync(join(f.outer, 'package-lock.json'), '');
    mkdirSync(join(f.root, 'nested'));
    writeFileSync(join(f.root, 'nested/package-lock.json'), '');
    const check = () => spawnSync('bash', [join(ROOT, 'scripts/check-deploy-lockfiles.sh'), manager], {
      cwd: f.root, env: f.env, encoding: 'utf8',
    });
    expect(check().status).toBe(0);
    for (const lock of ['package-lock.json', manager === 'pnpm' ? 'yarn.lock' : 'pnpm-lock.yaml']) {
      writeFileSync(join(f.root, lock), '');
      expect(check().stderr).toContain(`Foreign lockfile ${lock}`);
      rmSync(join(f.root, lock));
    }
  });

  it('runs the monorepo guard before the dev install', () => {
    const workflow = parse(readFileSync(join(ROOT, '.github/workflows/deploy-dev.yml'), 'utf8'));
    const steps = workflow.jobs.deploy.steps;
    const guard = steps.findIndex(step => step.name === 'Refuse foreign lockfiles');
    expect(guard).toBeGreaterThan(-1);
    expect(steps[guard].run).toBe('bash scripts/check-deploy-lockfiles.sh pnpm');
    expect(guard).toBeLessThan(steps.findIndex(step => step.name === 'Install dependencies'));
  });
});

describe('monorepo staged Next builds', () => {
  it.each(['0', '1'])('preserves live .next during the build and handles exit %s', status => {
    const f = fixture();
    const command = `source "$1"; if staged_next_build; then exit 0; else exit 1; fi`;
    const result = spawnSync('bash', ['-c', command, 'test', join(ROOT, 'scripts/lib/staged-next-build.sh')], {
      cwd: f.root, env: { ...f.env, BUILD_STATUS: status }, encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(Number(status));
    expect(readFileSync(join(f.root, '.next/BUILD_ID'), 'utf8'))
      .toBe(status === '0' ? 'new-build' : 'previous-build');
    expect(readdirSync(dirname(f.root)).some(name => name.startsWith('.deploy-app.'))).toBe(false);
  });

  it('runs the existing real build.sh failure/restart regressions', () => {
    expect(execFileSync('bash', [join(ROOT, 'scripts/build-restart-failed.test.sh')], {
      cwd: ROOT, encoding: 'utf8', timeout: 120_000,
    })).toContain('All build.sh RESTART_FAILED exit-code assertions passed.');
  }, 120_000);
});
