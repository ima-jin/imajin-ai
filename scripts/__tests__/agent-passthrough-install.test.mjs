import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chown, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { install, LIBEXEC, SOURCE_ERROR, TIMER, UPDATE_SERVICE } from '../../deploy/agent-passthrough/install.mjs';
import { STATE, UNITS, trustedPath } from '../../deploy/agent-passthrough/update.mjs';

const source = dirname(fileURLToPath(new URL('../../deploy/agent-passthrough/install.mjs', import.meta.url)));
const config = { nodeUrl: 'https://kernel.example', did: 'did:imajin:agent', actAs: 'did:imajin:org', keypairPath: '/agent/keypair.json' };
const sha = 'a'.repeat(40);
const release = { sha, sha256: 'b'.repeat(64), bytes: 1, format: 'mjs.gz',
  artifactPath: `/auth/api/agents/passthrough/release/${sha}/artifact` };
const files = [`${LIBEXEC}/update.mjs`, '/etc/imajin/agent-passthrough.json', `${UNITS}/${UPDATE_SERVICE}`, `${UNITS}/${TIMER}`];
const directories = [LIBEXEC, '/var/lib/imajin', STATE, '/etc/imajin', UNITS];
let root;

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'imajin-install-')); });
afterEach(async () => {
  // An early normalization rejection can precede other parallel mkdir callbacks.
  // Keep the fail-closed assertions unchanged; confine lifecycle changes to fixture teardown.
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

it('checks every bundle input and its ancestry even on dry-run', async () => {
  const inspect = vi.fn(async () => ({ uid: 0, mode: 0o755, isSymbolicLink: () => false }));
  await expect(install(config, { dryRun: true, trust: path => trustedPath(path, inspect) })).resolves.toMatchObject({ installed: false });
  for (const name of ['install.mjs', 'update.mjs', 'release.json']) {
    expect(inspect).toHaveBeenCalledWith(join(source, name));
  }
  expect(inspect).toHaveBeenCalledWith(dirname(source));
});

it.each([
  ['install.mjs', { uid: 1000 }, 'source_not_root_owned'],
  ['update.mjs', { mode: 0o664 }, 'source_writable'],
  ['release.json', { mode: 0o646 }, 'source_writable'],
  ['update.mjs', { isSymbolicLink: () => true }, 'source_symlink'],
  ['', { uid: 1000 }, 'source_not_root_owned'],
  ['', { mode: 0o775 }, 'source_writable'],
  ['..', { mode: 0o757 }, 'source_writable'],
  ['..', { isSymbolicLink: () => true }, 'source_symlink'],
])('refuses unsafe source %s before metadata reads or install mutations (%j)', async (name, patch, reason) => {
  const unsafe = join(source, name);
  const trust = path => trustedPath(path, async current => ({
    uid: 0, mode: 0o755, isSymbolicLink: () => false, ...(current === unsafe ? patch : {}),
  }));
  const loadRelease = vi.fn();
  const ctl = vi.fn();
  const execute = vi.fn();
  const setOwner = vi.fn();
  await expect(install(config, { root, trust, loadRelease, ctl, execute, setOwner })).rejects.toMatchObject({
    message: SOURCE_ERROR, reason,
  });
  expect(loadRelease).not.toHaveBeenCalled();
  expect(ctl).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(setOwner).not.toHaveBeenCalled();
  await expect(lstat(`${root}/usr`)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('normalizes all installed files and directories before invoking systemd, including reinstallation under umask 0077', async () => {
  const setOwner = vi.fn();
  for (const directory of directories) await mkdir(root + directory, { recursive: true });
  for (const file of files) await writeFile(root + file, 'old content', { mode: 0o600 });
  const ctl = vi.fn(() => {
    for (const path of [...files, ...directories]) expect(setOwner).toHaveBeenCalledWith(root + path, 0, 0);
  });
  const previous = process.umask(0o077);
  try {
    await install(config, { root, ctl, execute: vi.fn(), trust: vi.fn(), setOwner, loadRelease: async () => release });
  } finally { process.umask(previous); }
  if (process.platform !== 'win32') {
    for (const file of files) expect((await stat(root + file)).mode & 0o777).toBe(0o644);
    for (const directory of directories) expect((await stat(root + directory)).mode & 0o777).toBe(0o755);
  }
  expect(ctl).toHaveBeenCalledWith('start', UPDATE_SERVICE);
});

it('never starts systemd when ownership normalization fails', async () => {
  const ctl = vi.fn();
  await expect(install(config, { root, ctl, execute: vi.fn(), trust: vi.fn(),
    setOwner: vi.fn().mockRejectedValue(new Error('ownership denied')), loadRelease: async () => release,
  })).rejects.toMatchObject({ reason: 'ownership_normalization_failed' });
  expect(ctl).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('prints the actionable source refusal at the CLI without exposing config', async () => {
  await mkdir(join(root, 'passthrough'));
  for (const name of ['install.mjs', 'update.mjs']) await copyFile(join(source, name), join(root, 'passthrough', name));
  await writeFile(join(root, 'passthrough', 'release.json'), JSON.stringify(release));
  await chmod(join(root, 'passthrough'), 0o777);
  const configPath = join(root, 'openclaw.json');
  await writeFile(configPath, JSON.stringify({ plugins: { entries: { imajin: { config } } } }));
  const result = spawnSync(process.execPath, [join(root, 'passthrough', 'install.mjs'), '--dry-run', configPath], { encoding: 'utf8' });
  expect(result.status).toBe(1);
  // The copied source has the same owner; its writable directory also fails trust.
  const lines = result.stderr.trim().split('\n');
  expect(lines).toHaveLength(2);
  expect(lines[0]).toBe(SOURCE_ERROR);
  expect(lines[1]).toMatch(/^Agent passthrough install failed: source_(not_root_owned|writable)$/);
  expect(result.stderr).not.toContain(config.keypairPath);
});

it.skipIf(process.getuid?.() !== 0)('writes real root-owned outputs from staged agent-owned originals that satisfy updater trust', async () => {
  // CI's Linux container runs as root; no host systemd or accounts are touched.
  const stage = await mkdtemp('/root/imajin-installer-');
  try {
    await chmod(stage, 0o755);
    const bundle = join(stage, 'passthrough');
    await mkdir(bundle, { mode: 0o755 });
    for (const name of ['install.mjs', 'update.mjs']) {
      const original = join(root, name);
      await copyFile(join(source, name), original);
      await chown(original, 1000, 1000);
      expect((await stat(original)).uid).toBe(1000);
      await copyFile(original, join(bundle, name));
      await chown(join(bundle, name), 0, 0);
      await chmod(join(bundle, name), 0o644);
    }
    await writeFile(join(bundle, 'release.json'), JSON.stringify(release), { mode: 0o644 });
    const prefix = join(stage, 'installed');
    // Execute the real staged installer with real trust/chown; stub only host effects.
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { install } from ${JSON.stringify(join(bundle, 'install.mjs'))};
      await install(${JSON.stringify(config)}, { root: ${JSON.stringify(prefix)}, ctl() {}, execute() {} });
    `]);
    for (const path of [...files, ...directories]) {
      const info = await stat(prefix + path);
      expect([info.uid, info.gid, info.mode & 0o777]).toEqual([0, 0, files.includes(path) ? 0o644 : 0o755]);
      await expect(trustedPath(prefix + path)).resolves.toBeUndefined();
    }
    expect(await readFile(prefix + files[0], 'utf8')).toContain('verifyArtifact');
  } finally { await rm(stage, { recursive: true, force: true }); }
});
