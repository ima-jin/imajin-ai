import { afterEach, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadControlSigner, startControlProxy, mainControlProxy } from '../src/control-proxy-cli';

afterEach(() => vi.restoreAllMocks());
it('refuses arbitrary CLI paths and extra arguments before any file read', () => {
  for (const args of [['/tmp/foreign.json'], ['../key.json'], ['/etc/imajin/control-proxy.json', 'extra']]) {
    expect(() => mainControlProxy(args)).toThrow('Only /etc/imajin/control-proxy.json');
  }
});
it('reads the existing private file and signs a challenge without generating another credential', () => {
  const pair = generateKeyPairSync('ed25519');
  const seed = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const path = join(mkdtempSync(join(tmpdir(), 'control-signer-')), 'agent.json');
  writeFileSync(path, JSON.stringify({ did: 'did:imajin:box', privateKey: seed }), { mode: 0o600 });
  const sign = loadControlSigner(path, 'did:imajin:box');
  const challenge = randomBytes(32).toString('hex');
  expect(verify(null, Buffer.from(challenge), pair.publicKey, Buffer.from(sign(challenge), 'hex'))).toBe(true);
  expect(() => loadControlSigner(path, 'did:imajin:other')).toThrow('identity mismatch');
  chmodSync(path, 0o644);
  expect(() => loadControlSigner(path, 'did:imajin:box')).toThrow('owner-only');
});
it('refuses malformed private keys, directories and an unavailable config', () => {
  const directory = mkdtempSync(join(tmpdir(), 'control-signer-'));
  const path = join(directory, 'agent.json');
  writeFileSync(path, JSON.stringify({ did: 'did:imajin:box', privateKey: 'invalid' }), { mode: 0o600 });
  expect(() => loadControlSigner(path, 'did:imajin:box')).toThrow('identity mismatch');
  expect(() => loadControlSigner(directory, 'did:imajin:box')).toThrow('owner-only');
  expect(() => startControlProxy(join(directory, 'missing.json'))).toThrow();
});
