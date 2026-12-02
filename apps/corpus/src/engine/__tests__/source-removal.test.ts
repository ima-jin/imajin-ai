import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { crypto as authCrypto } from '@imajin/auth';
import { CorpusStore } from '../store';
import { EMBEDDING_DIMENSIONS, loadVectorExtension } from '../vector-store';
import { thread } from './support/thread-fixture';

const source = 'github:ima-jin/imajin-ai';
const owner = 'did:imajin:org';
const caller = 'did:imajin:jin';
const identity = { did: 'did:imajin:corpus', privateKey: authCrypto.generateKeypair().privateKey };
let dataDir: string;
let store: CorpusStore;
let db: Database.Database;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'corpus-removal-'));
  store = new CorpusStore({ dataDir });
  store.ingest(owner, [thread({ body: 'ruling preserved in history' })], undefined, 'sha1', identity);
  db = new Database(join(dataDir, createHash('sha256').update(owner).digest('hex'), 'index.db'));
  loadVectorExtension(db);
});
afterEach(() => {
  db.close();
  store.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('attested soft source removal', () => {
  it('hides all retrieval paths while retaining every data row and signed history', () => {
    const chunks = store.pendingChunks(owner, 100);
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => i === 0 ? 1 : 0);
    for (const chunk of chunks) store.storeChunkEmbedding(owner, chunk.id, vector);
    const tables = ['threads', 'thread_fts', 'corpus_sources', 'thread_blobs', 'blob_fts', 'thread_versions', 'embedding_chunks', 'vec_embeddings', 'ingestion_attestations'];
    const count = (table: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
    const counts = tables.map(count);
    expect(store.search(owner, { query: 'ruling', limit: 10 })).toHaveLength(1);
    expect(store.semanticSearch(owner, vector, 10)).toHaveLength(1);
    expect(store.deleteSource(owner, source, identity, caller)).toBe(1);
    expect(tables.map(count)).toEqual(counts);
    expect(store.search(owner, { query: 'ruling', limit: 10 })).toEqual([]);
    expect(store.semanticSearch(owner, vector, 10)).toEqual([]);
    expect(store.getThreadsByPk(owner, [1])).toEqual([]);
    expect(store.status(owner)).toMatchObject({ sources: [], threadCount: 0, pendingEmbeddings: 0 });
    expect(() => store.searchAtRef(owner, source, 'sha1', { query: 'ruling', limit: 10 })).toThrow('removed');
    const proof = db.prepare('SELECT * FROM corpus_source_removals').get() as { payload: string; signature: string; public_key: string };
    expect(authCrypto.verifySync(proof.signature, proof.payload, proof.public_key)).toBe(true);
    expect(JSON.parse(proof.payload)).toMatchObject({ type: 'corpus.source.removed', callerDid: caller, targetDid: owner, source });
    store.close();
    store = new CorpusStore({ dataDir });
    expect(store.status(owner).sources).toEqual([]);
    expect(store.deleteSource(owner, source, identity, caller)).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM corpus_source_removals').get()).toEqual({ n: 1 });
  });

  it('does not reactivate removed sources through ingest, sync state or owner transfer', () => {
    store.deleteSource(owner, source, identity, caller);
    expect(() => store.ingest(owner, [thread()])).toThrow('removed');
    expect(() => store.recordSourceState(owner, source, 'github:work', undefined, identity, caller, true)).toThrow('removed');
    expect(() => store.assertSourceAvailable(owner, source)).toThrow('removed');
    expect(() => store.transferSource(owner, 'did:imajin:other', source, identity)).toThrow('Removed');
    expect(store.pendingChunks(owner, 100)).toEqual([]);
  });

  it('rolls back removal when signing fails', () => {
    expect(() => store.deleteSource(owner, source, { did: identity.did, privateKey: 'invalid' }, caller)).toThrow();
    expect(store.status(owner).threadCount).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM corpus_source_removals').get()).toEqual({ n: 0 });
  });

  it('treats an unknown source as a no-op and does not affect another owner', () => {
    expect(store.deleteSource(owner, 'github:ima-jin/unknown', identity, caller)).toBe(0);
    store.ingest('did:imajin:other', [thread()]);
    store.deleteSource(owner, source, identity, caller);
    expect(store.status('did:imajin:other').threadCount).toBe(1);
  });
});
