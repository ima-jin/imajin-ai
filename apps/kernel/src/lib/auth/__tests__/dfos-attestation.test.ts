import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createNewEd25519Keypair, dagCborCanonicalEncode, decodeJwsUnsafe } from '@metalabel/dfos-protocol/crypto';
import { createIdentityChain, verifyChain } from '@imajin/dfos';
import { bytesToHex } from '@imajin/auth';
import { MemoryRelayStore } from '@metalabel/dfos-web-relay';
import { createCustomRelay } from '@/src/lib/registry/relay/create-relay';
import { databaseLane } from '@imajin/db/server';

const h = vi.hoisted(() => ({
  limit: vi.fn(), node: vi.fn(), health: vi.fn(), defer: vi.fn(), signing: vi.fn(), ingest: vi.fn(),
}));
vi.mock('@imajin/db', async original => ({
  ...await original<typeof import('@imajin/db')>(), deferAfterCommit: h.defer,
}));
vi.mock('@/src/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: h.limit }) }) }) },
  identities: {}, identityChains: {}, credentials: {},
}));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: h.node }));
vi.mock('../chain-emit-health', () => ({ recordChainEmitResult: h.health }));
vi.mock('../node-dfos-key', () => ({ nodeDfosSigningKey: h.signing }));
vi.mock('@/src/lib/registry/relay/local-node-ingest', () => ({ ingestLocalNodeOperations: h.ingest }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ warn: vi.fn(), error: vi.fn() }) }));

import { createAttestationEntry } from '../dfos';

const params = {
  issuer_did: 'did:imajin:personal', subject_did: 'did:imajin:subject', type: 'vouch',
  context_id: 'context', context_type: 'test', payload: null, issued_at: new Date(),
};

beforeEach(() => {
  vi.clearAllMocks();
  h.node.mockResolvedValue('did:imajin:node');
  h.defer.mockReturnValue(false);
  h.ingest.mockResolvedValue(false);
});

it('attributes DFOS database work and backs off repeated failed emissions', async () => {
  await setup();
  vi.stubEnv('DB_POOL_APPLICATION_NAME', 'kernel');
  h.node.mockImplementation(async () => {
    expect(databaseLane()).toBe('dfos-emit');
    throw new Error('unavailable');
  });
  const input = { ...params, context_id: 'retry-budget-test' };
  expect(await createAttestationEntry(input)).toBe(false);
  expect(await createAttestationEntry(input)).toBe(false);
  expect(h.node).toHaveBeenCalledOnce();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function setup() {
  const pair = createNewEd25519Keypair();
  vi.stubEnv('AUTH_PRIVATE_KEY', bytesToHex(pair.privateKey));
  h.signing.mockResolvedValue({ privateKeyHex: bytesToHex(pair.privateKey), publicKeyHex: bytesToHex(pair.publicKey) });
  vi.stubEnv('REGISTRY_SERVICE_URL', 'http://relay.test/registry');
  const chain = await createIdentityChain({
    privateKeyHex: bytesToHex(pair.privateKey), publicKeyHex: bytesToHex(pair.publicKey),
  });
  h.limit.mockResolvedValue([{ dfosDid: chain.did, log: chain.log }]);
  return chain;
}

it.each(['did:imajin:personal', 'did:imajin:organization'])('appends a verifiable attestation for acting identity %s to the real relay', async issuer_did => {
  vi.stubEnv('DB_POOL_APPLICATION_NAME', 'kernel');
  const chain = await setup();
  const store = new MemoryRelayStore();
  const relay = await createCustomRelay({ store, content: true });
  await relay.app.request('/proof/v1/operations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operations: chain.log }),
  });
  const fetch = vi.fn(async (url: string, options: RequestInit) =>
    relay.app.request(new URL(url).pathname.replace('/registry/relay', ''), options));
  vi.stubGlobal('fetch', fetch);
  h.ingest.mockImplementation(async operations => {
    const response = await fetch('http://relay.test/registry/relay/proof/v1/operations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations }),
    });
    const body = await response.json();
    return body.results.every((result: { status: string }) => result.status === 'new' || result.status === 'duplicate');
  });
  const input = { ...params, issuer_did, issued_at: new Date() };
  expect(await createAttestationEntry(input)).toBe(true);
  expect(h.health).toHaveBeenCalledWith(true);
  const token = JSON.parse(fetch.mock.calls[0][1].body as string).operations[0];
  const decoded = decodeJwsUnsafe(token)!;
  const expected = await dagCborCanonicalEncode({
    $schema: 'imajin:attestation:v1', issuer: issuer_did, subject: input.subject_did, type: input.type,
    context: { id: input.context_id, type: input.context_type }, payload: null,
    timestamp: input.issued_at.toISOString(),
  });
  expect(decoded.payload.documentCID).toBe(expected.cid.toString());
  expect(decoded.header.kid).toBe(`${chain.did}#${(await verifyChain(chain.log)).authKeys[0].id}`);
  expect(await store.getOperation(decoded.header.cid!)).toBeDefined();
});

it('counts missing signing configuration as a failed emit without a network call', async () => {
  vi.stubEnv('AUTH_PRIVATE_KEY', '');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect(await createAttestationEntry(params)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect(h.health).toHaveBeenCalledWith(false);
});

it('contains and counts preflight database failures', async () => {
  await setup();
  h.node.mockRejectedValue(new Error('database unavailable'));
  expect(await createAttestationEntry(params)).toBe(false);
  expect(h.health).toHaveBeenCalledWith(false);
});

it('counts a rejected relay response, even when HTTP status is 200', async () => {
  await setup();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ results: [{ status: 'rejected' }] })));
  expect(await createAttestationEntry(params)).toBe(false);
  expect(h.health).toHaveBeenCalledWith(false);
});

it('refuses a signer not present in the chain without contacting the relay', async () => {
  await setup();
  const other = createNewEd25519Keypair();
  h.signing.mockResolvedValue({ privateKeyHex: bytesToHex(other.privateKey), publicKeyHex: bytesToHex(other.publicKey) });
  vi.stubGlobal('fetch', vi.fn());
  expect(await createAttestationEntry(params)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it('refuses a stored chain DID that differs from the verified genesis', async () => {
  const chain = await setup();
  h.limit.mockResolvedValue([{ dfosDid: 'did:dfos:other', log: chain.log }]);
  vi.stubGlobal('fetch', vi.fn());
  expect(await createAttestationEntry(params)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it('does not reset health for queued delivery, then counts the actual post-commit failure', async () => {
  await setup();
  let deliver: (() => Promise<boolean>) | undefined;
  h.defer.mockImplementationOnce(callback => { deliver = callback; return true; });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ results: [{ status: 'rejected' }] })));
  expect(await createAttestationEntry(params)).toBe(true);
  expect(h.health).not.toHaveBeenCalled();
  expect(h.node).not.toHaveBeenCalled();
  expect(await deliver!()).toBe(false);
  expect(h.health).toHaveBeenCalledWith(false);
});
