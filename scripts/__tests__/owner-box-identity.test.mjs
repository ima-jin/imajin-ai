import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenClawStore, keypairReference, publicKeyDid, validateKeypair, writeStoreValue } from '../../deploy/owner-box/identity.mjs';

function keypair() {
  const keys = generateKeyPairSync('ed25519');
  const pair = {
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('hex'),
    publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
  };
  return { ...pair, did: publicKeyDid(pair.publicKey) };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(['ok', 'exit', 'pipe'])('pipes the value only on stdin, never argv/env/logs, on %s', async outcome => {
  const pair = keypair();
  const value = JSON.stringify(pair);
  const stdin = new EventEmitter();
  stdin.end = vi.fn(() => {
    if (outcome === 'pipe') stdin.emit('error', new Error(value));
  });
  const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
  vi.stubEnv('INHERITED_CREDENTIAL', value);
  const execute = vi.fn((_command, _args, _options, done) => {
    queueMicrotask(() => done(outcome === 'exit' ? new Error(value) : null, value, value));
    return { stdin };
  });
  const promise = writeStoreValue({ stateDir: '/tmp/private-runner' }, keypairReference(pair.did), value, '/opt/test-openclaw', execute);
  if (outcome === 'ok') await promise;
  else await expect(promise).rejects.toThrow(/^Sealed runner identity unavailable$/);
  expect(stdin.end.mock.calls[0][0] === value).toBe(true);
  const [, args, options] = execute.mock.calls[0];
  expect(args.slice(-4)).toEqual(['--value-file', '-', '--kind', 'secret']);
  expect(JSON.stringify([args, options, logs.map(log => log.mock.calls)]).includes(pair.privateKey)).toBe(false);
  expect(options.env).not.toHaveProperty('INHERITED_CREDENTIAL');
  expect(options).not.toHaveProperty('shell');
  expect(options).not.toHaveProperty('stdio', 'inherit');
});

it('checks the exact self-certifying DID, private/public relationship, and secret JSON shape', () => {
  const pair = keypair();
  expect(validateKeypair(JSON.stringify(pair), pair.did).signer.publicKey).toBe(pair.publicKey);
  for (const invalid of [null, pair.privateKey, {}, { ...pair, did: 'did:imajin:foreign' },
    { ...pair, privateKey: keypair().privateKey }, { ...pair, publicKey: 'not-hex' }]) {
    expect(() => validateKeypair(invalid, pair.did)).toThrow(/^Sealed runner identity unavailable$/);
  }
  expect(publicKeyDid('00'.repeat(32))).toBe(`did:imajin:${'1'.repeat(32)}`);
  expect(keypairReference(pair.did).id).toMatch(/^IMAJIN_AGENT_[A-F0-9]{64}_KEYPAIR$/);
});

it('refuses missing or incompatible installed tooling without accepting an arbitrary package', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'openclaw-mismatch-'));
  await expect(createOpenClawStore(directory).prepare()).rejects.toThrow(/^Sealed runner identity unavailable$/);
  await writeFile(join(directory, 'package.json'), JSON.stringify({ version: '0.0.0' }));
  await expect(createOpenClawStore(directory).prepare()).rejects.toThrow(/^Sealed runner identity unavailable$/);
});
