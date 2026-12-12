import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const h = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: h.spawn }));
import { identitySigner, keypairReference, publicKeyDid, readIdentity, resolveIdentity, sealIdentity, writeStore } from '../../deploy/owner-box/identity.mjs';
import { privateFile, writePrivateFile } from '../../deploy/owner-box/runner.mjs';

function pair() {
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  return { did: publicKeyDid(publicKey), publicKey,
    privateKey: keys.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex') };
}
afterEach(() => vi.restoreAllMocks());

it('sends key JSON only on stdin and discards both subprocess outputs', async () => {
  const identity = pair();
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = vi.fn(() => queueMicrotask(() => child.emit('close', 0)));
  h.spawn.mockReturnValue(child);
  const env = { HOME: '/private/runner' };
  const ref = keypairReference(identity.did);
  await writeStore(ref, identity, env);
  expect(child.stdin.end).toHaveBeenCalledWith(JSON.stringify(identity));
  expect(h.spawn).toHaveBeenCalledWith('/opt/imajin-node/bin/node', [
    '/opt/imajin-openclaw/lib/node_modules/openclaw/openclaw.mjs',
    'secrets', 'store', 'set', ref.id, '--kind', 'secret', '--value-file', '-',
  ], { env, stdio: ['pipe', 'ignore', 'ignore'], timeout: 120_000 });
  expect(JSON.stringify(h.spawn.mock.calls)).not.toContain(identity.privateKey);
});

it.each(['error', 'pipe', 'exit'])('maps %s subprocess failure to a value-free refusal', async failure => {
  const identity = pair();
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => queueMicrotask(() => {
    if (failure === 'exit') child.emit('close', 1);
    else (failure === 'pipe' ? child.stdin : child).emit('error', new Error(identity.privateKey));
  });
  h.spawn.mockReturnValue(child);
  await expect(writeStore(keypairReference(identity.did), identity, {})).rejects.toThrow('Identity store unavailable');
});

it('validates store readback before publishing public metadata and reloads without a key file', async () => {
  const identity = pair();
  const config = { stateDir: await mkdtemp(join(tmpdir(), 'identity-')) };
  let stored;
  const write = vi.fn(async (_ref, value, env) => {
    stored = structuredClone(value);
    expect(JSON.stringify(env)).not.toContain(identity.privateKey);
  });
  const resolve = vi.fn(async () => stored);
  const metadata = await sealIdentity(config, identity, { write, resolve });
  expect(metadata).toEqual({ did: identity.did, publicKey: identity.publicKey, keypair: keypairReference(identity.did) });
  const path = join(config.stateDir, 'identity.json');
  await writePrivateFile(path, metadata);
  expect(await readFile(path, 'utf8')).not.toContain(identity.privateKey);
  expect(await readIdentity(config, privateFile, resolve)).toEqual(identity);
  expect(write).toHaveBeenCalledOnce();
  expect(resolve).toHaveBeenCalledTimes(2);
});

it.each(['write', 'resolve', 'foreign', 'key', 'did'])('refuses %s failure without returning a reference or secret diagnostics', async failure => {
  const identity = pair();
  const write = vi.fn(async () => { if (failure === 'write') throw new Error(identity.privateKey); });
  const resolve = vi.fn(async () => {
    if (failure === 'resolve') throw new Error(identity.privateKey);
    if (failure === 'foreign') return pair();
    if (failure === 'key') return { ...identity, privateKey: pair().privateKey };
    if (failure === 'did') return { ...identity, did: 'did:imajin:foreign' };
    return identity;
  });
  await expect(sealIdentity({ stateDir: '/private' }, identity, { write, resolve })).rejects.toThrow('Identity store unavailable');
});

it('refuses file/env/inline/malformed references and invalid keypair identities', async () => {
  const identity = pair();
  for (const ref of [null, 'key', { ...keypairReference(identity.did), source: 'file' },
    { ...keypairReference(identity.did), provider: 'foreign' }, { ...keypairReference(identity.did), extra: true }]) {
    const resolve = vi.fn();
    await expect(resolveIdentity({ stateDir: '/private' }, ref, identity.did, resolve)).rejects.toThrow('unavailable');
    expect(resolve).not.toHaveBeenCalled();
  }
  for (const value of [null, {}, { ...identity, did: 'did:imajin:foreign' }, { ...identity, privateKey: pair().privateKey }]) {
    expect(() => identitySigner(value)).toThrow('Identity unavailable');
  }
  expect(publicKeyDid('00'.repeat(32))).toBe(`did:imajin:${'1'.repeat(32)}`);
});
