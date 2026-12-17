import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// fileURLToPath, not `.pathname`: on Windows the latter yields "/D:/...", which
// node then resolves against the cwd into "C:\D:\..." and cannot load.
const SCRIPT = fileURLToPath(new URL('../check-env.ts', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
describe('signed kernel callback configuration (#2798)', () => {
  it.each([
    'apps/kernel/.env.example',
    'packages/config/src/services.ts',
    'scripts/check-env.ts',
    'scripts/setup-local.sh',
    'docs/ENVIRONMENTS.md',
  ])('does not require a shared app webhook secret in %s', (file) => {
    expect(readFileSync(join(REPO_ROOT, file), 'utf8'))
      .not.toMatch(/(COFFEE|LEARN|MARKET|EVENTS|NOTIFY)_WEBHOOK_SECRET/);
  });
  it.each([
    ['deploy/README.md', '## Independently owned apps and corpus', 'MARKET'],
    ['docs/ops/DEPLOY-POSTURE.md', '## Independently owned apps', 'LEARN'],
    ['docs/ops/DEPLOY-POSTURE.md', '## Independently owned apps', 'COFFEE'],
    ['docs/ops/DEPLOY-POSTURE.md', '## Independently owned apps', 'MARKET'],
  ])('retains the temporary legacy Bearer for %s (%s) until its receiver deploys', (file, heading, app) => {
    const document = readFileSync(join(REPO_ROOT, file), 'utf8');
    const section = document.slice(document.indexOf(heading)).split('\n## ')[0].replace(/\s+/g, ' ');
    expect(document).toContain(heading);
    expect(section).toContain(`${app}_SERVICE_URL`);
    expect(section).toContain(`${app}_WEBHOOK_SECRET`);
    expect(section).toContain('`WEBHOOK_SECRET`');
    expect(section).toMatch(/legacy Bearer|Bearer-only/);
    const retention = `Keep \`${app}_SERVICE_URL\` and \`${app}_WEBHOOK_SECRET\` set`;
    expect(section.toLowerCase()).toContain(retention.toLowerCase());
    expect(section).toContain("after that receiver's signed verification is deployed and verified");
    expect(section).toContain('kernel-webhook-legacy.ts');
    expect(section).toContain('is set');
    expect(section).toMatch(/signature is additive|also sends a detached signature/);
    expect(section).not.toContain('the standalone app verifies the detached kernel signature');
  });
  it('documents the signed path as secret-free and gates legacy removal on all deployed standalone migrations', () => {
    const document = readFileSync(join(REPO_ROOT, 'docs/security/kernel-webhooks.md'), 'utf8')
      .replace(/\s+/g, ' ');
    expect(document).toContain("The kernel's signed delivery path does not require these shared secrets");
    expect(document).toContain('temporary legacy Bearers required only by the unmigrated receivers');
    expect(document).toContain('Keep the existing kernel');
    for (const app of ['COFFEE', 'LEARN', 'MARKET']) {
      expect(document).toContain(`${app}_WEBHOOK_SECRET`);
    }
    const removalNote = document.slice(document.indexOf('## Dated removal note'));
    expect(document).toContain('## Dated removal note');
    for (const migration of ['coffee#13', 'learn#15', 'market#15', 'events#38']) {
      expect(removalNote).toContain(migration);
    }
    expect(removalNote).toContain('migrations have merged and deployed');
    expect(document).toContain('The events#38 prerequisite and patched #2798 monorepo receiver describe the completed cutover');
  });
});
describe('retired Stripe Connect configuration (#2791)', () => {
  it.each([
    'apps/kernel/.env.example',
    'packages/config/src/services.ts',
    'scripts/check-env.ts',
    'docs/ENVIRONMENTS.md',
    'deploy/README.md',
  ])('keeps the Connect webhook secret out of %s', (file) => {
    expect(readFileSync(join(REPO_ROOT, file), 'utf8')).not.toContain('STRIPE_CONNECT_WEBHOOK_SECRET');
  });
});

// A local service with no kernel-specific vault behavior. URL contracts for
// external services remain in the shared manifest, but env discovery is local.
const SERVICE = 'corpus';

/** A fresh CHECK_ENV_ROOT with apps/<SERVICE>/ and deploy/ ready to populate. */
function makeRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'check-env-test-'));
  mkdirSync(join(dir, 'apps', SERVICE), { recursive: true });
  mkdirSync(join(dir, 'deploy'), { recursive: true });
  writeFileSync(join(dir, 'apps', SERVICE, 'package.json'), '{}');
  return dir;
}

function writeExample(dir, content) {
  writeFileSync(join(dir, 'apps', SERVICE, '.env.example'), content, 'utf8');
}

/** Writing a .env.local (even empty) is what makes hasEnvLocal true. */
function writeLocal(dir, content = '') {
  writeFileSync(join(dir, 'apps', SERVICE, '.env.local'), content, 'utf8');
}

/** A minimal deploy/ecosystem.<env>.config.js listing exactly `appNames` as pm2 targets. */
function writeEcosystem(dir, env, appNames) {
  const apps = appNames
    .map((name) => `    { "name": "${env}-${name}", "cwd": "/home/jin/${env}/imajin-ai/apps/${name}" }`)
    .join(',\n');
  writeFileSync(
    join(dir, 'deploy', `ecosystem.${env}.config.js`),
    `module.exports = {\n  "apps": [\n${apps}\n  ]\n};\n`,
    'utf8',
  );
}

function run(dir, args, envOverrides = {}) {
  try {
    const stdout = execFileSync('pnpm', ['exec', 'tsx', SCRIPT, ...args], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      env: { ...process.env, CHECK_ENV_ROOT: dir, ...envOverrides },
    });
    return { stdout, status: 0 };
  } catch (e) {
    return {
      stdout: (e.stdout?.toString() ?? '') + (e.stderr?.toString() ?? ''),
      status: e.status ?? 1,
    };
  }
}

describe('check-env local workspace discovery (#2517)', () => {
  it.each(['dev', 'prod'])('does not list absent standalone apps in %s', (env) => {
    const dir = makeRoot();
    writeExample(dir, '');
    writeLocal(dir);
    const result = run(dir, ['--env', env]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('checking 1 service(s)');
    expect(result.stdout).toContain(SERVICE);
    expect(result.stdout).not.toContain('events');
    expect(result.stdout).not.toContain('coffee');
  });

  it('rejects an explicit external app and keeps it out of valid names', () => {
    const result = run(makeRoot(), ['events']);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Unknown service(s)');
    expect(result.stdout).toContain(`Valid names: ${SERVICE}`);
    expect(result.stdout.split('Valid names:')[1]).not.toContain('events');
  });

  it('ignores rollback env files without a workspace manifest', () => {
    const dir = makeRoot();
    writeExample(dir, '');
    writeLocal(dir);
    mkdirSync(join(dir, 'apps/events'));
    writeFileSync(join(dir, 'apps/events/.env.local'), 'PORT=3006\n');
    writeFileSync(join(dir, 'apps/events/.env.example'), 'PORT=\n');
    expect(run(dir, []).stdout).toContain('checking 1 service(s)');
  });

  it.each([['dev', '3006', 0], ['prod', '7006', 0], ['prod', '3006', 1]])(
    'still validates shared standalone URL contracts in %s (%s)',
    (env, port, status) => {
      const dir = makeRoot();
      writeExample(dir, 'NEXT_PUBLIC_EVENTS_URL=\nEVENTS_SERVICE_URL=\n');
      writeLocal(dir, `NEXT_PUBLIC_EVENTS_URL=http://localhost:${port}\nEVENTS_SERVICE_URL=http://localhost:${port}\n`);
      const result = run(dir, ['--env', env, SERVICE]);
      expect(result.status).toBe(status);
      expect(result.stdout.includes('wrong port')).toBe(status !== 0);
    },
  );
});

describe('check-env ecosystem env (#3307)', () => {
  function writeEnvApps(dir, env, apps) {
    writeFileSync(join(dir, 'deploy', `ecosystem.${env}.config.js`),
      `module.exports = ${JSON.stringify({ apps })};\n`);
  }

  it.each(['dev', 'prod'])('checks corpus and kernel with the real %s ecosystem and no server env', (env) => {
    const dir = makeRoot();
    writeExample(dir, '');
    writeLocal(dir);
    mkdirSync(join(dir, 'apps/kernel'));
    writeFileSync(join(dir, 'apps/kernel/package.json'), '{}');
    writeFileSync(join(dir, 'apps/kernel/.env.example'), 'RELAY_AUTHORITY=\n');
    writeFileSync(join(dir, 'apps/kernel/.env.local'), '');
    const manifest = `ecosystem.${env}.config.js`;
    writeFileSync(join(dir, 'deploy', manifest), readFileSync(join(REPO_ROOT, 'deploy', manifest)));
    const vault = join(dir, 'vault.json');
    writeFileSync(vault, '{}');
    const result = run(dir, ['--env', env, 'corpus', 'kernel'], {
      VAULT_PATH: vault, VAULT_ALLOW_BOOTSTRAP: '0',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('All checks passed.');
    expect(result.stdout).not.toContain('RELAY_AUTHORITY');
  });

  it.each(['dev', 'prod'])('accepts required vars supplied by the %s service ecosystem env', (env) => {
    const dir = makeRoot();
    writeExample(dir, 'RELAY_AUTHORITY=\nPORT=\n');
    writeLocal(dir);
    writeEnvApps(dir, env, [{
      cwd: `/home/jin/${env}/imajin-ai/apps/${SERVICE}`,
      env: { RELAY_AUTHORITY: 'registry.example.test', PORT: 8013 },
    }]);
    expect(run(dir, ['--env', env, SERVICE]).status).toBe(0);
  });

  it.each([
    ['missing from both sources', SERVICE, 'dev', {}],
    ['empty ecosystem value', SERVICE, 'dev', { RELAY_AUTHORITY: '  ' }],
    ['another service', 'kernel', 'dev', { RELAY_AUTHORITY: 'registry.example.test' }],
    ['another environment', SERVICE, 'prod', { RELAY_AUTHORITY: 'registry.example.test' }],
  ])('still errors for a required var %s', (_label, service, env, values) => {
    const dir = makeRoot();
    writeExample(dir, 'RELAY_AUTHORITY=\n');
    writeLocal(dir);
    writeEnvApps(dir, env, [{ cwd: `/apps/${service}`, env: values }]);
    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/missing.*RELAY_AUTHORITY/);
  });

  it('does not borrow env from a sibling process sharing the same cwd', () => {
    const dir = makeRoot();
    writeExample(dir, 'RELAY_AUTHORITY=\n');
    writeLocal(dir);
    writeEnvApps(dir, 'dev', [
      { cwd: `/apps/${SERVICE}`, env: {} },
      { cwd: `/apps/${SERVICE}`, env: { RELAY_AUTHORITY: 'registry.example.test' } },
    ]);
    expect(run(dir, [SERVICE]).status).toBe(1);
  });

  it('validates ecosystem ports with pm2 precedence over .env.local', () => {
    const dir = makeRoot();
    writeExample(dir, 'PORT=\n');
    writeLocal(dir, 'PORT=8013\n');
    writeEnvApps(dir, 'dev', [{ cwd: `/apps/${SERVICE}`, env: { PORT: 9999 } }]);
    const result = run(dir, [SERVICE]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('wrong port');
  });
});

describe('check-env annotations', () => {
  it('required-missing -> error', () => {
    const dir = makeRoot();
    writeExample(dir, 'REQUIRED_KEY=\n');
    writeLocal(dir, '');

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('missing');
    expect(result.stdout).toContain('REQUIRED_KEY');
  });

  it('optional-missing -> ok (+warn)', () => {
    const dir = makeRoot();
    writeExample(dir, '# optional\nOPTIONAL_KEY=\n');
    writeLocal(dir, '');

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('optional, not set');
    expect(result.stdout).toContain('OPTIONAL_KEY');
  });

  it('vault-sourced-missing -> ok', () => {
    const dir = makeRoot();
    writeExample(dir, '# vault-sourced: fetched at boot via loadFromVault, do not set locally\nVAULT_KEY=\n');
    writeLocal(dir, '');

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('all good');
    expect(result.stdout).not.toContain('VAULT_KEY');
  });

  it('vault-sourced-present -> warn', () => {
    const dir = makeRoot();
    writeExample(dir, '# vault-sourced: fetched at boot via loadFromVault, do not set locally\nVAULT_KEY=\n');
    writeLocal(dir, 'VAULT_KEY=hand-provisioned-value\n');

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('vault-sourced');
    expect(result.stdout).toContain('VAULT_KEY');
    expect(result.stdout).toContain('deprecated hand-provisioned value present; remove after rotation');
  });

  it('deprecated-present -> warn', () => {
    const dir = makeRoot();
    writeExample(dir, '# deprecated: legacy fallback, remove after migration\nDEPRECATED_KEY=\n');
    writeLocal(dir, 'DEPRECATED_KEY=still-set\n');

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('deprecated');
    expect(result.stdout).toContain('DEPRECATED_KEY');
    expect(result.stdout).toContain('legacy fallback, remove after migration');
  });

  it('deprecated-missing -> ok, no warning', () => {
    const dir = makeRoot();
    writeExample(dir, '# deprecated: legacy fallback, remove after migration\nDEPRECATED_KEY=\n');
    writeLocal(dir, '');

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('all good');
  });

  it('a truly required key next to annotated ones still hard-errors (no regression)', () => {
    const dir = makeRoot();
    writeExample(
      dir,
      '# optional\nOPTIONAL_KEY=\n# vault-sourced: fetched at boot\nVAULT_KEY=\nREQUIRED_KEY=\n',
    );
    writeLocal(dir, '');

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('missing');
    expect(result.stdout).toContain('REQUIRED_KEY');
    // The annotated keys must not also be reported as hard-missing errors.
    expect(result.stdout).not.toMatch(/missing.*OPTIONAL_KEY/);
    expect(result.stdout).not.toMatch(/missing.*VAULT_KEY/);
  });
});

describe('check-env per-env deploy targets', () => {
  it('service-not-in-target with no .env.local -> ok (warn)', () => {
    const dir = makeRoot();
    writeExample(dir, 'SOME_KEY=\n');
    writeEcosystem(dir, 'dev', ['kernel']); // deliberately excludes SERVICE
    // No .env.local written at all.

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('not a deploy target for this env');
  });

  it('service-in-target with no .env.local -> error', () => {
    const dir = makeRoot();
    writeExample(dir, 'SOME_KEY=\n');
    writeEcosystem(dir, 'dev', ['kernel', SERVICE]);
    // No .env.local written at all.

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("required for this env's deploy target");
  });

  it('the same service can be a target in one env and not the other (mirrors corpus prod/dev, #2246/#2232)', () => {
    const dir = makeRoot();
    writeExample(dir, 'SOME_KEY=\n');
    writeEcosystem(dir, 'dev', [SERVICE]);
    writeEcosystem(dir, 'prod', ['kernel']); // SERVICE excluded from prod

    const devResult = run(dir, ['--env', 'dev', SERVICE]);
    expect(devResult.status).toBe(1);
    expect(devResult.stdout).toContain("required for this env's deploy target");

    const prodResult = run(dir, ['--env', 'prod', SERVICE]);
    expect(prodResult.status).toBe(0);
    expect(prodResult.stdout).toContain('not a deploy target for this env');
  });

  it("falls back to the port heuristic when no ecosystem file is present", () => {
    const dir = makeRoot();
    writeExample(dir, 'SOME_KEY=\n');
    // No ecosystem file: corpus has a nonzero port, so it remains required.

    const result = run(dir, ['--env', 'dev', SERVICE]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("required for this env's deploy target");
  });
});

// ── Vault file check (#2412) ────────────────────────────────────────────────
//
// A configured VAULT_PATH whose file is absent must stop the deploy here, before
// pm2 restarts the kernel into an empty vault. VAULT_PATH lives in the pm2
// ecosystem file (not .env.local), so these fixtures write it there; the
// process-env override is exercised separately.

/** A CHECK_ENV_ROOT whose only checked service is a clean, env-satisfied kernel. */
function makeKernelRoot({ vaultPath, extraEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-env-vault-test-'));
  mkdirSync(join(dir, 'apps', 'kernel'), { recursive: true });
  mkdirSync(join(dir, 'deploy'), { recursive: true });
  writeFileSync(join(dir, 'apps', 'kernel', 'package.json'), '{}');
  writeFileSync(join(dir, 'apps', 'kernel', '.env.example'), '', 'utf8');
  writeFileSync(join(dir, 'apps', 'kernel', '.env.local'), '', 'utf8');

  const envEntries = { ...extraEnv };
  if (vaultPath !== undefined) envEntries.VAULT_PATH = vaultPath;
  const envBlock = Object.entries(envEntries)
    .map(([key, value]) => `        "${key}": "${value}"`)
    .join(',\n');
  writeFileSync(
    join(dir, 'deploy', 'ecosystem.dev.config.js'),
    `module.exports = {\n  "apps": [\n    { "name": "dev-jin", "cwd": "/home/jin/dev/imajin-ai/apps/kernel", "env": {\n${envBlock}\n    } }\n  ]\n};\n`,
    'utf8',
  );
  return dir;
}

function runKernel(dir, envOverrides = {}) {
  const baseEnv = { ...process.env, CHECK_ENV_ROOT: dir };
  delete baseEnv.VAULT_PATH;
  delete baseEnv.VAULT_ALLOW_BOOTSTRAP;
  try {
    const stdout = execFileSync('pnpm', ['exec', 'tsx', SCRIPT, '--env', 'dev', 'kernel'], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      env: { ...baseEnv, ...envOverrides },
    });
    return { stdout, status: 0 };
  } catch (e) {
    return {
      stdout: (e.stdout?.toString() ?? '') + (e.stderr?.toString() ?? ''),
      status: e.status ?? 1,
    };
  }
}

describe('check-env vault file (#2412)', () => {
  it('fails when the configured VAULT_PATH file does not exist', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'check-env-vault-empty-')), 'vault.dev.json');
    const dir = makeKernelRoot({ vaultPath: missing });

    const result = runKernel(dir);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('VAULT_PATH file does not exist');
    expect(result.stdout).toContain(missing);
  });

  it('passes when the configured VAULT_PATH file exists', () => {
    const vaultDir = mkdtempSync(join(tmpdir(), 'check-env-vault-present-'));
    const present = join(vaultDir, 'vault.dev.json');
    writeFileSync(present, '{"version":1,"entries":[]}', 'utf8');
    const dir = makeKernelRoot({ vaultPath: present });

    const result = runKernel(dir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('vault file present');
  });

  it('fails on a deliberately wrong VAULT_PATH from the process env, overriding the ecosystem file', () => {
    const vaultDir = mkdtempSync(join(tmpdir(), 'check-env-vault-override-'));
    const good = join(vaultDir, 'vault.dev.json');
    writeFileSync(good, '{"version":1,"entries":[]}', 'utf8');
    const dir = makeKernelRoot({ vaultPath: good });

    const result = runKernel(dir, { VAULT_PATH: join(vaultDir, 'vault.typo.json') });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('vault.typo.json');
  });

  it('expands a leading ~ against the home directory, like the kernel does', () => {
    const home = mkdtempSync(join(tmpdir(), 'check-env-vault-home-'));
    mkdirSync(join(home, '.imajin'), { recursive: true });
    writeFileSync(join(home, '.imajin', 'vault.dev.json'), '{"version":1,"entries":[]}', 'utf8');
    const dir = makeKernelRoot({ vaultPath: '~/.imajin/vault.dev.json' });

    expect(runKernel(dir, { HOME: home, USERPROFILE: home }).status).toBe(0);

    const emptyHome = mkdtempSync(join(tmpdir(), 'check-env-vault-nohome-'));
    expect(runKernel(dir, { HOME: emptyHome, USERPROFILE: emptyHome }).status).toBe(1);
  });

  it('allows a missing file (warning only) when the explicit bootstrap flag is set', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'check-env-vault-bootstrap-')), 'vault.dev.json');
    const dir = makeKernelRoot({ vaultPath: missing });

    const result = runKernel(dir, { VAULT_ALLOW_BOOTSTRAP: '1' });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('VAULT_ALLOW_BOOTSTRAP is set');
  });

  it('reads the bootstrap flag from the ecosystem file too', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'check-env-vault-eco-bootstrap-')), 'vault.dev.json');
    const dir = makeKernelRoot({ vaultPath: missing, extraEnv: { VAULT_ALLOW_BOOTSTRAP: 'true' } });

    expect(runKernel(dir).status).toBe(0);
  });

  it('does not treat VAULT_ALLOW_BOOTSTRAP=0 as a bootstrap request', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'check-env-vault-zero-')), 'vault.dev.json');
    const dir = makeKernelRoot({ vaultPath: missing });

    expect(runKernel(dir, { VAULT_ALLOW_BOOTSTRAP: '0' }).status).toBe(1);
  });

  it('skips the vault check when no VAULT_PATH is configured anywhere', () => {
    const dir = makeKernelRoot();

    const result = runKernel(dir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('VAULT_PATH not set');
  });

  it('does not check the vault when the kernel is not among the checked services', () => {
    const dir = makeRoot();
    writeExample(dir, '');
    writeLocal(dir, '');

    const result = run(dir, ['--env', 'dev', SERVICE]);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('vault');
  });
});

// ── Kernel cron secret (#2550, epic #2241) ──────────────────────────────────
//
// The cron bearer secret is a vault grant, not an env var: nothing about it may
// be required in .env.local. The deploy fails closed through the scheduler's
// bootstrap identity instead (minted + granted by provisioning), and when that
// is missing the failure must point at the vault, not at a hand edit.

const REAL_KERNEL_EXAMPLE = join(REPO_ROOT, 'apps', 'kernel', '.env.example');

function makeCronRoot(localContent) {
  const dir = makeKernelRoot();
  writeFileSync(
    join(dir, 'apps', 'kernel', '.env.example'),
    'KERNEL_CRON_VAULT_BOOTSTRAP_DID=\nKERNEL_CRON_VAULT_BOOTSTRAP_PRIVATE_KEY=\n',
    'utf8',
  );
  writeFileSync(join(dir, 'apps', 'kernel', '.env.local'), localContent, 'utf8');
  return dir;
}

describe('check-env kernel cron secret (#2550)', () => {
  it('does not declare or require CRON_SECRET anywhere in the kernel .env.example', () => {
    const example = readFileSync(REAL_KERNEL_EXAMPLE, 'utf8');
    expect(example).not.toMatch(/^CRON_SECRET=/m);
  });

  it("declares the scheduler's bootstrap identity as required (no optional/vault-sourced annotation)", () => {
    const lines = readFileSync(REAL_KERNEL_EXAMPLE, 'utf8').split('\n');
    for (const key of ['KERNEL_CRON_VAULT_BOOTSTRAP_DID', 'KERNEL_CRON_VAULT_BOOTSTRAP_PRIVATE_KEY']) {
      const index = lines.findIndex((line) => line.startsWith(`${key}=`));
      expect(index).toBeGreaterThan(-1);
      // check-env treats a recognised annotation comment directly above a key as
      // "not required"; it must not be present here.
      expect(lines[index - 1]).not.toMatch(/^#\s*(optional|vault-sourced|deprecated)/);
    }
  });

  it('passes without CRON_SECRET once the deploy has provisioned the scheduler identity', () => {
    const result = runKernel(
      makeCronRoot('KERNEL_CRON_VAULT_BOOTSTRAP_DID=did:imajin:abc\nKERNEL_CRON_VAULT_BOOTSTRAP_PRIVATE_KEY=deadbeef\n'),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('CRON_SECRET');
  });

  it('fails the deploy when the scheduler identity was not provisioned, and points at the vault, not .env.local', () => {
    const result = runKernel(makeCronRoot(''));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('KERNEL_CRON_VAULT_BOOTSTRAP_DID');
    expect(result.stdout).toContain('scripts/provision-service-bootstrap.mjs');
    expect(result.stdout).toContain('do not hand-set');
    expect(result.stdout).not.toContain('CRON_SECRET');
  });

  it('ignores a leftover CRON_SECRET in .env.local beyond the usual extra-key warning', () => {
    const result = runKernel(
      makeCronRoot(
        'KERNEL_CRON_VAULT_BOOTSTRAP_DID=did:imajin:abc\nKERNEL_CRON_VAULT_BOOTSTRAP_PRIVATE_KEY=deadbeef\nCRON_SECRET=stale\n',
      ),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('extra');
  });
});
