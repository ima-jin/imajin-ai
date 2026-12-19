import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryRelayStore, projectIndex, type IndexReadStore, type IndexRowBatch } from '@metalabel/dfos-web-relay';
import { PostgresRelayStore } from '../postgres-store';
import { createCustomRelay } from '../create-relay';

vi.setConfig({ hookTimeout: 30_000 });
let database: PGlite;
let store: PostgresRelayStore;
let memory: MemoryRelayStore;
const at = '2026-01-01T00:00:00.000Z';
const newer = '2026-02-01T00:00:00.000Z';
const migration = readFileSync(resolve('migrations/0250_relay_index_v0.sql'), 'utf8');
const batch: IndexRowBatch = {};
for (const [i, key] of ['a', 'B', 'z'].entries()) {
  const publicRead = i === 0;
  const time = i === 2 ? newer : at;
  (batch.identities ??= []).push({
    did: key, headCID: key, opCount: 1, genesisAt: time, headAt: at, isDeleted: i === 2,
    profile: i === 2 ? null : { anchor: key, publicRead, name: 'Literal %_ Name', docSchema: 'profile' },
  });
  (batch.content ??= []).push({
    contentId: key, genesisCID: key, headCID: key, creatorDID: key, isDeleted: i === 2,
    opCount: 1, genesisAt: time, headAt: at, currentDocumentCID: key, publicRead,
    docSchema: 'post', title: 'Literal %_ Title',
  });
  (batch.credits ??= []).push({ contentId: key, rows: [0, 1].map((position) => ({
    contentId: key, position, did: key, role: 'author', hasClaim: false,
  })) });
  (batch.artifacts ??= []).push({ cid: key, signerDID: key, docSchema: 'post', createdAt: time, ingestedAt: at });
  (batch.countersignatures ??= []).push({
    cid: key, witnessDID: 'witness', relation: i === 0 ? 'like' : null, targetCID: key,
    jwsToken: 'public-proof', createdAt: time, ingestedAt: at,
  });
  (batch.operations ??= []).push({ cid: key, kind: 'identity-op', chainId: key, createdAt: time, ingestedAt: at });
  (batch.identityKeys ??= []).push({ did: key, keyId: key, publicKeyMultibase: 'opaque-key' });
  (batch.operationSignerKeys ??= []).push({ cid: key, publicKeyMultibase: 'opaque-key' });
  (batch.contentSigners ??= []).push({ contentId: key, did: 'delegate' });
}

beforeAll(async () => {
  database = new PGlite();
  const baseline = readFileSync(resolve('migrations/0001_kernel_baseline.sql'), 'utf8');
  const statements = baseline.replaceAll(/^--.*$/gm, '').split(';').filter((statement) =>
    /^\s*(?:CREATE|ALTER)[^\n]*\brelay(?:\.|\s*$)/.test(statement));
  await database.exec(statements.join(';') + ';');
  await database.exec(readFileSync(resolve('migrations/0236_relay_055_store_contract.sql'), 'utf8'));
  await database.exec(migration);
  store = new PostgresRelayStore(drizzle(database) as never);
});
afterAll(async () => { await database.close(); });
beforeEach(async () => {
  await database.exec(`TRUNCATE relay.relay_index_rows, relay.relay_index_memberships, relay.relay_index_cursor,
    relay.relay_operations, relay.relay_operation_log, relay.relay_identity_chains, relay.relay_public_credentials,
    relay.relay_pending_operations`);
  memory = new MemoryRelayStore();
  await store.applyIndexRows(batch);
  await memory.applyIndexRows(batch);
});

async function parity<K extends keyof IndexReadStore>(method: K, query: Parameters<IndexReadStore[K]>[0]) {
  // The query/return correlation is checked at each call; the union signature
  // otherwise demands the intersection of all nine distinct parameter shapes.
  const sqlCall = store[method] as (input: typeof query) => Promise<unknown>;
  const memoryCall = memory[method] as (input: typeof query) => Promise<unknown>;
  expect(await sqlCall.call(store, query)).toEqual(await memoryCall.call(memory, query));
}

describe('Postgres index/v0 contract against pinned upstream reference', () => {
  it('replays migration and projection writes without losing source rows or cursor', async () => {
    const cursor = { logCursor: 'held-cid', sweep: { scope: 'public' as const, after: 'a' } };
    await store.setIndexCursor(cursor);
    await database.exec("INSERT INTO relay.relay_operations (cid,jws_token,chain_type,chain_id) VALUES ('held','proof','artifact','issuer')");
    await database.exec(migration);
    await database.exec(migration);
    await store.applyIndexRows(batch);
    expect(await new PostgresRelayStore(drizzle(database) as never).getIndexCursor()).toEqual(cursor);
    expect(await store.getOperation('held')).toBeDefined();
    expect(await store.queryIndexIdentities({ limit: 10 })).toHaveLength(3);
  });

  it('matches identity ordering, all filters, literal substring and opaque key semantics', async () => {
    for (const query of [
      {}, { did: 'a' }, { did: 'missing' }, { key: 'opaque-key' }, { key: 'OPAQUE-key' },
      { hasPublicProfile: true }, { hasPublicProfile: false }, { nameContains: '%_' },
      { nameContains: 'name' }, { nameContains: 'absent' }, { after: 'B' }, { after: 'absent' },
      { order: 'genesisAt.desc' as const }, { order: 'headAt.desc' as const },
      { order: 'genesisAt.desc' as const, orderedAfter: { timestamp: at, key: 'B' } },
      { did: 'a', hasPublicProfile: false, key: 'opaque-key' },
    ]) await parity('queryIndexIdentities', { limit: 2, ...query });
    expect((await store.queryIndexIdentities({ limit: 10 })).map((row) => row.did)).toEqual(['B', 'a', 'z']);
    expect((await store.queryIndexIdentities({ key: 'opaque-key', limit: 10 })).at(-1)?.isDeleted).toBe(true);
  });

  it('matches content filters including signer, privacy and compound order', async () => {
    for (const query of [
      {}, { contentId: 'a' }, { creator: 'B' }, { signer: 'delegate' }, { signer: 'stranger' },
      { docSchema: 'post' }, { documentCID: 'z' }, { publicRead: true }, { publicRead: false },
      { isDeleted: true }, { isDeleted: false }, { titleContains: '%_' }, { titleContains: 'absent' },
      { titleContains: '' }, { after: 'B' }, { order: 'headAt.desc' as const },
      { order: 'genesisAt.desc' as const, orderedAfter: { timestamp: newer, key: 'z' } },
      { creator: 'B', publicRead: true },
    ]) await parity('queryIndexContent', { limit: 2, ...query });
  });

  it('replaces public-head credits without deletes and uses the composite position cursor', async () => {
    for (const query of [
      {}, { did: 'a' }, { contentId: 'B' }, { role: 'author' }, { role: 'missing' },
      { after: { contentId: 'B', position: 0 } }, { did: 'a', role: 'missing' },
    ]) await parity('queryIndexCredits', { limit: 2, ...query });
    await store.applyIndexRows({ credits: [{ contentId: 'a', rows: [] }] });
    expect(await store.queryIndexCredits({ contentId: 'a', limit: 10 })).toEqual([]);
    expect((await database.query("SELECT active FROM relay.relay_index_rows WHERE kind='credit' AND key='a'")).rows)
      .toEqual([{ active: false }, { active: false }]);
  });

  it('matches artifact and accepted countersignature filters and recency ties', async () => {
    for (const query of [
      {}, { cid: 'B' }, { signer: 'a' }, { docSchema: 'missing' }, { after: 'B' },
      { order: 'createdAt.desc' as const }, { order: 'ingestedAt.desc' as const },
      { order: 'createdAt.desc' as const, orderedAfter: { timestamp: at, key: 'B' } },
    ]) await parity('queryIndexArtifacts', { limit: 2, ...query });
    for (const query of [
      {}, { relation: 'like' }, { relation: 'missing' }, { after: 'B' },
      { order: 'createdAt.desc' as const }, { order: 'ingestedAt.desc' as const },
      { order: 'createdAt.desc' as const, orderedAfter: { timestamp: at, key: 'B' } },
    ]) await parity('queryIndexCountersignatures', { witness: 'witness', limit: 2, ...query });
    await parity('queryIndexCountersignatures', { witness: 'stranger', limit: 10 });
    expect(await store.queryIndexCountersignatures({ witness: 'witness', limit: 1 }))
      .toEqual([expect.not.objectContaining({ witnessDID: expect.anything() })]);
  });

  it('matches operation filters, signed/receipt clocks and bytewise key ties', async () => {
    for (const query of [
      {}, { kind: 'identity-op' as const }, { kind: 'content-op' as const }, { chainId: 'a' },
      { signerKey: 'opaque-key' }, { signerKey: 'OPAQUE-key' },
      { orderedAfter: { timestamp: at, key: 'B' } }, { chainId: 'B', signerKey: 'missing' },
    ]) {
      for (const order of ['createdAt.desc', 'ingestedAt.desc'] as const) {
        await parity('queryIndexOperations', { limit: 2, order, ...query });
      }
    }
  });

  it('reads only held credentials and matches wildcard resource/action precedence and field projection', async () => {
    const grants = ['a', 'B', 'z'].map((cid, i) => ({
      cid, issuerDID: cid, att: [{ resource: i === 0 ? 'chain:*' : 'chain:example', action: 'read', extra: 'omit' }],
      exp: 2_000_000_000, jwsToken: 'public-grant', createdAt: i === 2 ? newer : at, ingestedAt: at,
    }));
    for (const grant of grants) await store.addPublicCredential(grant);
    await memory.seed({ publicCredentials: grants });
    for (const query of [
      {}, { issuer: 'B' }, { issuer: 'absent' }, { resource: 'chain:example' },
      { resource: 'chain:other' }, { resource: 'api:example' }, { action: 'read' }, { action: 'write' },
      { resource: 'chain:example', action: 'write' }, { after: 'B' },
      { order: 'createdAt.desc' as const }, { order: 'ingestedAt.desc' as const },
      { order: 'createdAt.desc' as const, orderedAfter: { timestamp: at, key: 'B' } },
    ]) await parity('queryIndexCredentials', { limit: 2, ...query });
    await database.exec("UPDATE relay.relay_public_credentials SET revoked_by='signed-revocation' WHERE cid='a'");
    expect(await store.queryIndexCredentials({ issuer: 'a', limit: 10 })).toEqual([]);
  });

  it('resolves both cascade reverse lookups and leaves missing subjects empty', async () => {
    for (const key of ['a', 'missing']) {
      await parity('getIndexIdentityDIDsByProfileAnchor', key);
      await parity('getIndexContentIdsByDocumentCID', key);
    }
  });

  it('rolls back a partial index batch, retaining the cursor for retry', async () => {
    await store.setIndexCursor({ logCursor: 'before', sweep: null });
    await expect(store.applyIndexRows({
      identities: [{ ...batch.identities![0], did: 'rollback' }],
      content: [{ ...batch.content![0], contentId: null as never }],
    })).rejects.toThrow();
    expect(await store.queryIndexIdentities({ did: 'rollback', limit: 1 })).toEqual([]);
    expect(await store.getIndexCursor()).toEqual({ logCursor: 'before', sweep: null });
  });

  it('boots without projection I/O and catches existing signed data up from zero in resumable budgets', async () => {
    await database.exec('TRUNCATE relay.relay_index_rows, relay.relay_index_memberships');
    const relay = await createCustomRelay({ store, content: true });
    expect(await store.getIndexCursor()).toBeUndefined();
    expect(await store.queryIndexIdentities({ limit: 10 })).toEqual([]);
    const first = await projectIndex(store, { budget: 1 });
    expect(first.projected).toBe(1);
    expect(first.caughtUp).toBe(false);
    const cursor = await store.getIndexCursor();
    const restarted = new PostgresRelayStore(drizzle(database) as never);
    expect(await restarted.getIndexCursor()).toEqual(cursor);
    expect((await projectIndex(restarted, { budget: 1 })).projected).toBe(1);
    expect((await projectIndex(restarted, { budget: 1 })).caughtUp).toBe(true);
    expect(await store.queryIndexIdentities({ did: relay.did, limit: 1 })).toHaveLength(1);
    await store.setIndexCursor({ logCursor: 'lost-log-position', sweep: null });
    expect((await projectIndex(store, { budget: 1 })).projected).toBe(1);
  });

  it('pages pre-upgrade operations using their persisted receipt clock without rewriting log history', async () => {
    await database.exec('TRUNCATE relay.relay_index_rows, relay.relay_index_memberships');
    const relay = await createCustomRelay({ store, content: true });
    await database.exec(`UPDATE relay.relay_operation_log SET ingested_at = '';
      UPDATE relay.relay_operations SET created_at = '${at}'`);
    const source = (await database.query('SELECT cid, jws_token, ingested_at FROM relay.relay_operation_log ORDER BY seq')).rows;
    expect((await store.readLog({ limit: 10 }))!.entries.every((entry) => entry.ingestedAt === at)).toBe(true);
    expect((await projectIndex(store, { budget: 10 })).projected).toBe(2);
    const first = await (await relay.app.request('/index/v0/operations?limit=1')).json();
    expect(first.operations).toHaveLength(1);
    expect(first.operations[0].ingestedAt).toBe(at);
    const secondResponse = await relay.app.request(`/index/v0/operations?limit=1&after=${first.next}`);
    expect(secondResponse.status).toBe(200);
    const second = await secondResponse.json();
    expect(second.operations).toHaveLength(1);
    expect(second.operations[0].cid).not.toBe(first.operations[0].cid);
    const last = await (await relay.app.request(`/index/v0/operations?limit=1&after=${second.next}`)).json();
    expect(last).toMatchObject({ operations: [], next: null });
    expect((await database.query('SELECT cid, jws_token, ingested_at FROM relay.relay_operation_log ORDER BY seq')).rows).toEqual(source);
  });

  it('retries cursor persistence failure without skipping or duplicating signed operations', async () => {
    await createCustomRelay({ store, content: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cursor = vi.spyOn(store, 'setIndexCursor').mockRejectedValueOnce(new Error('cursor fault'));
    try {
      expect(await projectIndex(store, { budget: 1 })).toEqual({ projected: 0, swept: 0, caughtUp: false });
      expect(await store.getIndexCursor()).toBeUndefined();
      expect((await projectIndex(store, { budget: 1 })).projected).toBe(1);
      expect(await store.getIndexCursor()).toMatchObject({ logCursor: expect.any(String) });
      expect(cursor).toHaveBeenCalledTimes(2);
    } finally {
      cursor.mockRestore();
      warn.mockRestore();
    }
  });

  it('resumes bounded full/public visibility sweeps from their persisted content key', async () => {
    await store.setIndexCursor({ logCursor: null, sweep: { scope: 'all', after: null } });
    expect(await projectIndex(store, { budget: 1 })).toEqual({ projected: 0, swept: 1, caughtUp: false });
    expect(await store.getIndexCursor()).toMatchObject({ sweep: { scope: 'all', after: 'B' } });
    const restarted = new PostgresRelayStore(drizzle(database) as never);
    expect((await projectIndex(restarted, { budget: 1 })).swept).toBe(1);
    expect(await store.getIndexCursor()).toMatchObject({ sweep: { scope: 'all', after: 'a' } });
    await store.setIndexCursor({ logCursor: null, sweep: { scope: 'public', after: null } });
    expect((await projectIndex(store, { budget: 1 })).swept).toBe(1);
    expect(await store.getIndexCursor()).toMatchObject({ sweep: { scope: 'public', after: 'a' } });
    expect((await projectIndex(store, { budget: 1 })).caughtUp).toBe(true);
  });

  it('serves public read-only routes with next cursors and rejects malformed query values', async () => {
    const relay = await createCustomRelay({ store, content: true });
    const request = relay.app.request.bind(relay.app);
    const identities = await request('/index/v0/identities?limit=2');
    expect(identities.status).toBe(200);
    const first = await identities.json();
    expect(first.identities.map((row: { did: string }) => row.did)).toEqual(['B', 'a']);
    expect(first.next).toBe('a');
    const second = await (await request(`/index/v0/identities?limit=2&after=${first.next}`)).json();
    expect(second.identities.map((row: { did: string }) => row.did)).toEqual(['z']);
    expect(second.next).toBeNull();
    const operations = await (await request('/index/v0/operations?limit=2')).json();
    expect(operations.operations.map((row: { cid: string }) => row.cid)).toEqual(['B', 'a']);
    expect(typeof operations.next).toBe('string');
    const next = await (await request(`/index/v0/operations?limit=2&after=${operations.next}`)).json();
    expect(next.operations.map((row: { cid: string }) => row.cid)).toEqual(['z']);
    expect(next.next).toBeNull();
    for (const path of [
      '/identities?hasPublicProfile=1', '/identities?order=bogus', '/operations?order=bogus',
      '/operations?after=bad', '/identities?order=headAt.desc&after=bad', '/credits?after=bad',
      '/content?publicRead=1', '/content?isDeleted=1', '/artifacts?order=bogus',
      '/credentials?order=bogus', '/countersignatures?order=bogus',
    ]) expect((await request(`/index/v0${path}`)).status, path).toBe(400);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect((await request('/index/v0/identities', { method })).status).toBe(404);
    }
  });
});
