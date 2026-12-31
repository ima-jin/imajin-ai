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

const fixtureIO = vi.hoisted(() => {
  const pending = new Set();
  return {
    pending,
    track(operation) {
      pending.add(operation);
      operation.then(() => pending.delete(operation), () => pending.delete(operation));
      return operation;
    },
  };
});

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal();
  // Observe the installer's real I/O, including siblings left by Promise.all's
  // early rejection. Reads can also precede another write in those siblings.
  const operations = ['chown', 'chmod', 'copyFile', 'lstat', 'mkdir', 'mkdtemp', 'readFile', 'stat', 'writeFile'];
  return { ...fs, ...Object.fromEntries(operations.map(name => [
    name, (...args) => fixtureIO.track(fs[name](...args)),
  ])) };
});

async function cleanup(directory, remove = rm) {
  // Settled operations may enqueue follow-up I/O, so drain until quiescent.
  while (fixtureIO.pending.size) await Promise.allSettled([...fixtureIO.pending]);
  await remove(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'imajin-install-')); });
afterEach(async () => { await cleanup(root); });

it('waits for pending and follow-up fixture writes before removing the temp directory', async () => {
  const writing = mkdir(join(root, 'pending'));
  expect(fixtureIO.pending.has(writing)).toBe(true);
  await writing;
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const remove = vi.fn(rm);
  fixtureIO.track(first.promise).then(() => fixtureIO.track(second.promise));
  const cleaning = cleanup(root, remove);
  try {
    expect(remove).not.toHaveBeenCalled();
    first.resolve();
    await new Promise(resolve => setImmediate(resolve));
    expect(remove).not.toHaveBeenCalled();
  } finally {
    first.resolve();
    second.resolve();
    await cleaning;
  }
  expect(remove).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledWith(root, {
    recursive: true, force: true, maxRetries: 5, retryDelay: 50,
  });
  await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('drains rejected fixture I/O without skipping temp-directory removal', async () => {
  const operation = Promise.withResolvers();
  const remove = vi.fn(rm);
  fixtureIO.track(operation.promise);
  const cleaning = cleanup(root, remove);
  expect(remove).not.toHaveBeenCalled();
  operation.reject(new Error('ownership denied'));
  await cleaning;
  expect(remove).toHaveBeenCalledOnce();
  await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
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
  } finally { await cleanup(stage); }
});
