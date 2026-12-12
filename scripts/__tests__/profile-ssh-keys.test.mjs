import { expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, stat, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { parseProfileSshKey } from '../../deploy/owner-box/ssh-public-keys.mjs';
import { syncAuthorizedKeys } from '../../deploy/owner-box/authorized-keys.mjs';
import { publicSshKey, sshField } from './fixtures/ssh-public.mjs';

it.each([
  ['ed25519', {}], ['rsa', { modulusLength: 3072 }], ['rsa', { modulusLength: 4096 }],
  ['ec', { namedCurve: 'prime256v1' }], ['ec', { namedCurve: 'secp384r1' }], ['ec', { namedCurve: 'secp521r1' }],
])('accepts canonical %s public keys and discards comments', (type, options) => {
  const key = publicSshKey(type, options);
  const parsed = parseProfileSshKey(`  ${key} workstation  `);
  expect(parsed.publicKey).toBe(key);
  expect(parsed.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
});

it('refuses RSA below 3072 bits', () => {
  expect(() => parseProfileSshKey(publicSshKey('rsa', { modulusLength: 2048 }))).toThrow('public key');
});

it.each([
  null, 12, '', 'x'.repeat(8193), '-----BEGIN OPENSSH PRIVATE KEY-----',
  '-----BEGIN RSA PRIVATE KEY-----', 'PuTTY-User-Key-File-3: ssh-ed25519',
  'ssh-ed25519 AAAA\nssh-ed25519 AAAA', 'ssh-ed25519 AAAA\0', 'ssh-dss AAAA',
  'command="whoami" ssh-ed25519 AAAA', 'ssh-ed25519-cert-v01@openssh.com AAAA',
  'ssh-ed25519 @@@', 'ssh-ed25519 AAA', 'ssh-ed25519 AAAA',
])('refuses malformed, private, options, certificate, or multiline input %j', value => {
  expect(() => parseProfileSshKey(value)).toThrow();
});

it('rejects private-shaped comments, extra wire fields, wrong algorithms, short keys and invalid EC points', () => {
  const good = publicSshKey();
  expect(() => parseProfileSshKey(`${good} private_key`)).toThrow();
  const wire = Buffer.from(good.split(' ')[1], 'base64');
  expect(() => parseProfileSshKey(`ssh-rsa ${wire.toString('base64')}`)).toThrow();
  expect(() => parseProfileSshKey(`ssh-ed25519 ${Buffer.concat([wire, Buffer.from([0])]).toString('base64')}`)).toThrow();
  const short = Buffer.concat([sshField('ssh-ed25519'), sshField(Buffer.alloc(31))]);
  expect(() => parseProfileSshKey(`ssh-ed25519 ${short.toString('base64')}`)).toThrow();
  const ec = Buffer.concat([sshField('ecdsa-sha2-nistp256'), sshField('nistp256'), sshField(Buffer.alloc(65, 4))]);
  expect(() => parseProfileSshKey(`ecdsa-sha2-nistp256 ${ec.toString('base64')}`)).toThrow();
});

it('replaces exactly, deduplicates, removes missing keys on redeploy, empties the set, and no-ops identical contents', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-sync-'));
  const a = publicSshKey(), b = publicSshKey();
  await mkdir(join(directory, '.ssh'));
  const path = join(directory, '.ssh/authorized_keys');
  await writeFile(path, 'bootstrap key\n');
  expect(await syncAuthorizedKeys(directory, [a, b, a])).toBe(true);
  expect(await readFile(path, 'utf8')).toBe([a, b].sort((left, right) => left.localeCompare(right, 'en')).join('\n') + '\n');
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(join(directory, '.ssh'))).mode & 0o777).toBe(0o700);
  const before = (await stat(path)).mtimeMs;
  expect(await syncAuthorizedKeys(directory, [b, a])).toBe(false);
  expect((await stat(path)).mtimeMs).toBe(before);
  await syncAuthorizedKeys(directory, [b]);
  expect(await readFile(path, 'utf8')).toBe(b + '\n');
  await syncAuthorizedKeys(directory, []);
  expect(await readFile(path, 'utf8')).toBe('');
});

it('does not overwrite access on invalid or missing pull context', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-refuse-'));
  const key = publicSshKey();
  await syncAuthorizedKeys(directory, [key]);
  for (const bad of [undefined, null, {}, Array(1025).fill(key), ['invalid']]) {
    await expect(syncAuthorizedKeys(directory, bad)).rejects.toThrow();
  }
  expect(await readFile(join(directory, '.ssh/authorized_keys'), 'utf8')).toBe(key + '\n');
});

it.each(['directory', 'file'])('refuses symlinked SSH %s without changing its target', async kind => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-symlink-'));
  const outside = await mkdtemp(join(tmpdir(), 'ssh-outside-'));
  await writeFile(join(outside, 'authorized_keys'), 'untouched');
  if (kind === 'directory') await symlink(outside, join(directory, '.ssh'));
  else {
    await mkdir(join(directory, '.ssh'));
    await symlink(join(outside, 'authorized_keys'), join(directory, '.ssh/authorized_keys'));
  }
  await expect(syncAuthorizedKeys(directory, [])).rejects.toThrow('Unsafe');
  expect(await readFile(join(outside, 'authorized_keys'), 'utf8')).toBe('untouched');
});
