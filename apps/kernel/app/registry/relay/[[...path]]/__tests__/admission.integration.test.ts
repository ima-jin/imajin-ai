import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { MemoryRelayStore, ingestOperations } from '@metalabel/dfos-web-relay';
import { createIdentityChain, createSigner, verifyChain } from '@imajin/dfos';
import { createJwt, createNewEd25519Keypair, dagCborCanonicalEncode, signPayloadEd25519 } from '@metalabel/dfos-protocol/crypto';
import { signContentOperation } from '@metalabel/dfos-protocol/chain';
import { buildApiIdentityHeaders, signApiIdentityRequest } from '@metalabel/dfos-protocol/credentials';
import { createCustomRelay } from '@/src/lib/registry/relay/create-relay';

const state = vi.hoisted(() => ({
  store: null as unknown as MemoryRelayStore,
  attested: vi.fn(),
  requireAuth: vi.fn(),
}));

vi.mock('@/src/lib/registry/relay/postgres-store', () => ({
  PostgresRelayStore: class { constructor() { return state.store; } },
}));
vi.mock('@/src/db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => [] }) }) },
}));
vi.mock('@/src/lib/registry/relay/peer-attestations', () => ({
  isRelayPeerAttested: state.attested,
}));
vi.mock('@imajin/auth', () => ({
  hexToBytes: (hex: string) => new Uint8Array(Buffer.from(hex, 'hex')),
  requireAuth: state.requireAuth,
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const bytesToHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const authority = 'dev-registry.imajin.ai';
const mount = 'https://dev-jin.imajin.ai/registry/relay';
let route: typeof import('../route');
let peer: Awaited<ReturnType<typeof makePeer>>;
let audience: string;

async function makePeer() {
  const pair = createNewEd25519Keypair();
  const chain = await createIdentityChain({
    privateKeyHex: bytesToHex(pair.privateKey), publicKeyHex: bytesToHex(pair.publicKey),
  });
  const identity = await verifyChain(chain.log);
  expect((await ingestOperations(chain.log, state.store))[0].status).toBe('new');
  return { pair, chain, keyId: identity.authKeys[0].id };
}

async function legacyProof(claims = {}, pair = peer.pair) {
  const now = Math.floor(Date.now() / 1000);
  return createJwt({
    header: { alg: 'EdDSA', typ: 'JWT', kid: `${peer.chain.did}#${peer.keyId}` },
    payload: { iss: peer.chain.did, sub: peer.chain.did, aud: audience, iat: now - 1, exp: now + 60, ...claims },
    sign: async message => signPayloadEd25519(message, pair.privateKey),
  });
}

async function submit(proof?: string) {
  return route.POST(new Request(`${mount}/proof/v1/operations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(proof ? { authorization: `DFOS ${proof}` } : {}) },
    body: JSON.stringify({ operations: peer.chain.log }),
  }));
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('RELAY_AUTHORITY', authority);
  vi.stubEnv('RELAY_STORE', 'postgres');
  state.store = new MemoryRelayStore();
  const relay = await createCustomRelay({ store: state.store });
  const advertisement = await (await relay.app.request('/.well-known/dfos-relay')).json();
  audience = relay.did;
  vi.stubEnv('RELAY_DID', audience);
  vi.stubEnv('RELAY_PROFILE_JWS', advertisement.profile);
  state.attested.mockResolvedValue(true);
  state.requireAuth.mockResolvedValue({ error: 'Not authenticated', status: 401 });
  peer = await makePeer();
  route = await import('../route');
});
afterEach(() => vi.unstubAllEnvs());

describe('single write gate against the actual 0.55 relay', () => {
  it('admits an attested peer with a real JWT without a second API-AUTH rejection', async () => {
    const operation = await contentOperation();
    const res = await route.POST(new Request(`${mount}/proof/v1/operations`, {
      method: 'POST', headers: { authorization: `DFOS ${await legacyProof()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ operations: [operation.jwsToken] }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ results: [{ status: 'new' }] });
    expect(await state.store.getOperation(operation.operationCID)).toBeDefined();
    expect(state.attested).toHaveBeenCalledOnce();
    expect(state.attested).toHaveBeenCalledWith(peer.chain.did);
    expect(state.requireAuth).not.toHaveBeenCalled();
  });

  it('rejects a real valid JWT from an unattested DID before ingestion', async () => {
    state.attested.mockResolvedValue(false);
    const commit = vi.spyOn(state.store, 'commit');
    const res = await submit(await legacyProof());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'peer_not_attested' });
    expect(commit).not.toHaveBeenCalled();
  });

  it('admits a new self-certifying identity without trusting client identity headers', async () => {
    const pair = createNewEd25519Keypair();
    const chain = await createIdentityChain({
      privateKeyHex: bytesToHex(pair.privateKey), publicKeyHex: bytesToHex(pair.publicKey),
    });
    const res = await route.POST(new Request(`${mount}/proof/v1/operations`, {
      method: 'POST', headers: { 'x-imajin-relay-writer': peer.chain.did, 'x-acting-as': 'did:imajin:org' },
      body: JSON.stringify({ operations: chain.log }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ results: [{ status: 'new' }] });
    expect(await state.store.getIdentityChain(chain.did)).toBeDefined();
    expect(state.attested).not.toHaveBeenCalled();
    expect(state.requireAuth).not.toHaveBeenCalled();
  });

  it('verifies native API-AUTH rather than reinterpreting it as a legacy JWT, and refuses replay', async () => {
    const body = new TextEncoder().encode(JSON.stringify({ operations: peer.chain.log }));
    const { proof } = await signApiIdentityRequest({
      method: 'POST', host: authority, path: '/proof/v1/operations', body,
      kid: `${peer.chain.did}#${peer.keyId}`, jti: 'compatibility-boundary-fixture',
      sign: async message => signPayloadEd25519(message, peer.pair.privateKey),
    });
    expect((await submit(proof)).status).toBe(200);
    expect((await submit(proof)).status).toBe(409);
    expect(state.attested).not.toHaveBeenCalled();
    expect(state.requireAuth).not.toHaveBeenCalled();
  });

  it.each([{ aud: 'another-relay' }, { exp: 1 }])('rejects invalid real JWT claims %j', async claims => {
    expect((await submit(await legacyProof(claims))).status).toBe(401);
    expect(state.attested).not.toHaveBeenCalled();
  });

  it('rejects a JWT signed by a different key', async () => {
    expect((await submit(await legacyProof({}, createNewEd25519Keypair()))).status).toBe(401);
    expect(state.attested).not.toHaveBeenCalled();
  });

  it.each([undefined, 'did:imajin:org'])('preserves Imajin credentials with acting identity %s', async actingAs => {
    state.requireAuth.mockResolvedValue({ identity: { id: 'did:imajin:human', actingAs } });
    const res = await route.POST(new Request(`${mount}/proof/v1/operations`, {
      method: 'POST', headers: { authorization: 'Bearer test-credential' },
      body: JSON.stringify({ operations: peer.chain.log }),
    }));
    expect(res.status).toBe(200);
    expect(state.attested).not.toHaveBeenCalled();
  });
});

describe('native blob write authorization', () => {
  async function blobFixture() {
    const operation = await contentOperation();
    expect((await ingestOperations([operation.jwsToken], state.store))[0].status).toBe('new');
    const contentId = (await state.store.getOperation(operation.operationCID))!.chainId;
    return {
      path: `/content/${contentId}/blob/${operation.operationCID}`,
      body: new TextEncoder().encode(JSON.stringify({ title: 'authority fixture' })),
    };
  }

  async function blobProof(fixture: Awaited<ReturnType<typeof blobFixture>>, overrides = {}, signer = peer) {
    return (await signApiIdentityRequest({
      method: 'PUT', host: authority, path: fixture.path, body: fixture.body,
      kid: `${signer.chain.did}#${signer.keyId}`, jti: 'blob-write-fixture',
      sign: async message => signPayloadEd25519(message, signer.pair.privateKey),
      ...overrides,
    })).proof;
  }

  function putBlob(fixture: Awaited<ReturnType<typeof blobFixture>>, proof?: string) {
    return route.PUT(new Request(`${mount}${fixture.path}`, {
      method: 'PUT', headers: proof ? { authorization: `DFOS ${proof}` } : {}, body: fixture.body,
    }));
  }

  it('admits only the verified operation signer and rejects replay', async () => {
    const fixture = await blobFixture();
    const proof = await blobProof(fixture);
    expect((await putBlob(fixture, proof)).status).toBe(200);
    expect((await putBlob(fixture, proof)).status).toBe(409);
    expect(state.requireAuth).not.toHaveBeenCalled();
    expect(state.attested).not.toHaveBeenCalled();
  });

  it('refuses a valid proof from a different DID without committing a blob', async () => {
    const fixture = await blobFixture();
    const stranger = await makePeer();
    const commit = vi.spyOn(state.store, 'commit');
    expect((await putBlob(fixture, await blobProof(fixture, {}, stranger))).status).toBe(403);
    expect(commit).not.toHaveBeenCalled();
  });

  it('does not admit an anonymous blob upload', async () => {
    expect((await putBlob(await blobFixture())).status).toBe(401);
  });

  it.each([
    { host: 'attacker.example' }, { path: '/different' }, { method: 'POST' },
    { body: new Uint8Array([1]) }, { iat: 1 }, { jti: undefined },
  ])('rejects a proof with incorrect binding or freshness %j', async overrides => {
    const fixture = await blobFixture();
    const commit = vi.spyOn(state.store, 'commit');
    expect((await putBlob(fixture, await blobProof(fixture, overrides))).status).toBe(401);
    expect(commit).not.toHaveBeenCalled();
  });
});

describe('self-certifying operation validation', () => {
  it('accepts signed content and deduplicates replay without extending the log', async () => {
    const operation = await contentOperation();
    const deposit = () => route.POST(new Request(`${mount}/proof/v1/operations`, {
      method: 'POST', body: JSON.stringify({ operations: [operation.jwsToken] }),
    }));
    expect(await (await deposit()).json()).toMatchObject({ results: [{ status: 'new' }] });
    const before = await state.store.readLog({ limit: 100 });
    expect(await (await deposit()).json()).toMatchObject({ results: [{ status: 'duplicate' }] });
    expect(await state.store.readLog({ limit: 100 })).toEqual(before);
  });

  it('never commits an operation whose own signature is invalid', async () => {
    const operation = await contentOperation();
    const parts = operation.jwsToken.split('.');
    const signature = Buffer.from(parts[2], 'base64url');
    signature[0] ^= 1;
    parts[2] = signature.toString('base64url');
    const commit = vi.spyOn(state.store, 'commit');
    const res = await route.POST(new Request(`${mount}/proof/v1/operations`, {
      method: 'POST', body: JSON.stringify({ operations: [parts.join('.')] }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ results: [{ status: 'rejected' }] });
    expect(commit).not.toHaveBeenCalled();
    expect(await state.store.getOperation(operation.operationCID)).toBeUndefined();
  });

  it.each([{}, { operations: [] }, { operations: [1] }, { operations: Array(101).fill('invalid') }])(
    'rejects invalid operation envelope %j before committing', async body => {
      const commit = vi.spyOn(state.store, 'commit');
      const res = await route.POST(new Request(`${mount}/proof/v1/operations`, {
        method: 'POST', body: JSON.stringify(body),
      }));
      expect(res.status).toBe(400);
      expect(commit).not.toHaveBeenCalled();
    },
  );

  it.each(['declared', 'streamed'])('enforces the 16 MiB body bound for %s requests', async mode => {
    const commit = vi.spyOn(state.store, 'commit');
    const res = await route.POST(new Request(`${mount}/proof/v1/operations`, {
      method: 'POST',
      headers: mode === 'declared' ? { 'content-length': String((16 << 20) + 1) } : {},
      body: mode === 'streamed' ? new Uint8Array((16 << 20) + 1) : '{}',
    }));
    expect(res.status).toBe(413);
    expect(commit).not.toHaveBeenCalled();
  });

  it('rejects invalid JSON before ingestion', async () => {
    const res = await route.POST(new Request(`${mount}/proof/v1/operations`, { method: 'POST', body: '{' }));
    expect(res.status).toBe(400);
  });
});

async function contentOperation() {
  const doc = await dagCborCanonicalEncode({ title: 'authority fixture' });
  return signContentOperation({
    operation: {
      version: 1, type: 'create', did: peer.chain.did, documentCID: doc.cid.toString(),
      baseDocumentCID: null, createdAt: new Date().toISOString(),
    },
    signer: createSigner(bytesToHex(peer.pair.privateKey)), kid: `${peer.chain.did}#${peer.keyId}`,
  });
}

describe('authority, public reads and discovery', () => {
  it('serves and advertises the relay document on the legacy path mount', async () => {
    const wellKnown = await route.GET(new Request(`${mount}/.well-known/dfos-relay`));
    expect(wellKnown.status).toBe(200);
    expect(await wellKnown.json()).toMatchObject({ openapi: '/openapi.json', ingestion: 'open' });
    const document = await route.GET(new Request(`${mount}/openapi.json`));
    expect(document.status).toBe(200);
    expect(await document.json()).toMatchObject({
      openapi: expect.any(String), servers: [{ url: `https://${authority}` }],
      paths: { '/proof/v1/operations': expect.any(Object) },
    });
    const read = await route.GET(new Request(`${mount}/proof/v1/identities/${peer.chain.did}`));
    expect(read.status).toBe(200);
    expect(state.requireAuth).not.toHaveBeenCalled();
  });

  async function privateBlob() {
    const doc = await dagCborCanonicalEncode({ title: 'authority fixture' });
    const operation = await contentOperation();
    expect((await ingestOperations([operation.jwsToken], state.store))[0].status).toBe('new');
    const contentId = (await state.store.getOperation(operation.operationCID))!.chainId;
    await state.store.commit({
      kind: 'blob', key: { creatorDID: peer.chain.did, documentCID: doc.cid.toString() },
      bytes: new TextEncoder().encode('private fixture'),
    });
    return `/content/${contentId}/blob`;
  }

  it.each([authority, 'dev-jin.imajin.ai', 'attacker.example'])('checks proof host %s against configuration, not forwarding headers', async host => {
    const path = await privateBlob();
    const { proof } = await signApiIdentityRequest({
      method: 'GET', host, path, kid: `${peer.chain.did}#${peer.keyId}`,
      sign: async message => signPayloadEd25519(message, peer.pair.privateKey),
    });
    const res = await route.GET(new Request(`${mount}${path}`, {
      headers: { ...buildApiIdentityHeaders({ proof }), host, 'x-forwarded-host': host },
    }));
    expect(res.status).toBe(host === authority ? 200 : 401);
    if (host === authority) expect(await res.text()).toBe('private fixture');
  });

  it('returns 401 rather than an unconfigured-authority 503 for a private read without proof', async () => {
    const path = await privateBlob();
    expect((await route.GET(new Request(`${mount}${path}`))).status).toBe(401);
  });

  it('wires the documented authorities into both hosted kernel processes', () => {
    const require = createRequire(import.meta.url);
    for (const [env, name, expected] of [
      ['dev', 'dev-jin', authority], ['prod', 'prod-jin', 'registry.imajin.ai'],
    ]) {
      const config = require(`${process.cwd()}/deploy/ecosystem.${env}.config.js`);
      expect(config.apps.find((app: { name: string }) => app.name === name).env.RELAY_AUTHORITY).toBe(expected);
      expect(readFileSync('docs/ENVIRONMENTS.md', 'utf8')).toContain(expected);
    }
    expect(readFileSync('apps/kernel/.env.example', 'utf8')).toContain('RELAY_AUTHORITY=localhost:3000');
  });
});
