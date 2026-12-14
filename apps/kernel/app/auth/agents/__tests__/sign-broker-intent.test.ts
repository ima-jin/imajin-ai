// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { crypto as authCrypto } from '@imajin/auth';
import { signBrokerIntent } from '../sign-broker-intent';

const keys = authCrypto.generateKeypair();
const actorDid = 'did:imajin:owner';
const expected = { brokerDid: actorDid, didA: 'did:imajin:a', didB: 'did:imajin:b', action: 'connect' };
const payload = { ...expected, actorDid, purpose: 'agent.connection.broker:v1' };
const input = { actorDid, message: JSON.stringify(payload) };
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('imajin_did', actorDid);
  localStorage.setItem('imajin_keypair', JSON.stringify(keys));
  vi.stubGlobal('crypto', webcrypto);
});
afterEach(() => { localStorage.clear(); vi.unstubAllGlobals(); });

describe('browser owner broker signature', () => {
  it('signs the exact intent with the owner key locally', async () => {
    const signature = await signBrokerIntent(input, expected);
    expect(authCrypto.verifySync(signature, input.message, keys.publicKey)).toBe(true);
  });
  it.each(['brokerDid', 'didA', 'didB', 'action', 'actorDid', 'purpose'])('never signs a mismatched %s', async field => {
    await expect(signBrokerIntent({ ...input, message: JSON.stringify({ ...payload, [field]: 'other' }) }, expected))
      .rejects.toThrow('does not match');
  });
  it('does not echo a malformed local key record in an error', async () => {
    localStorage.setItem('imajin_keypair', '{malformed local record');
    await expect(signBrokerIntent(input, expected)).rejects.toThrow('Your signing key is unavailable.');
  });
  it('rejects a stale key for another signed-in identity', async () => {
    localStorage.setItem('imajin_did', 'did:imajin:other');
    await expect(signBrokerIntent(input, expected)).rejects.toThrow('Sign in with your identity key');
  });
  it.each([null, {}, { privateKey: 'invalid' }, { privateKey: 123 }])('rejects unavailable or malformed key material', async value => {
    if (value === null) localStorage.removeItem('imajin_keypair');
    else localStorage.setItem('imajin_keypair', JSON.stringify(value));
    await expect(signBrokerIntent(input, expected)).rejects.toThrow('signing key is unavailable');
  });
});
