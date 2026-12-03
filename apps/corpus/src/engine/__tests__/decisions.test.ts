import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { crypto } from '@imajin/auth';
import { extractDecisions, projectDecisions } from '../decisions';
import { CorpusEngine } from '../index';
import { CorpusStore } from '../store';
import type { ThreadDocument } from '../types';
import { createCorpusApp } from '../../routes';
import { mintTestClaimHeader } from '../../__tests__/support/mint-test-claim';

const owner = 'did:imajin:org';
const source = 'github:ima-jin/imajin-ai';
const issueUrl = 'https://github.com/ima-jin/imajin-ai/issues/1726';
const rulingUrl = `${issueUrl}#issuecomment-6374011762`;
const ruling = "DECISION ruled · corpus owner (#1726/#1175) · c — a repo/org group DID keyed by source owns the index; agent DID (Jin) and Ryan's DID call it via corpus:read/corpus:write grants onBehalfOf — Ryan 2026-10-23";
const card = 'DECISION · corpus owner · Who owns the index? · options a) agent b) principal c) source org · rec: c · age: 0d';
const identity = { did: 'did:imajin:corpus', privateKey: crypto.generateKeypair().privateKey };
const kernelKey = crypto.generateKeypair();

vi.mock('../../lib/source-owner', () => ({ resolveCorpusDid: vi.fn(async () => 'did:imajin:org') }));
vi.mock('../../lib/corpus-identity', () => ({
  loadCorpusIdentity: () => identity, markCorpusIdentityUsedForSigning: vi.fn(),
}));
vi.mock('../../lib/attestation-forwarder', () => ({
  forwardIngestionAttestation: vi.fn(async () => ({ ok: true })),
}));

function thread(overrides: Partial<ThreadDocument> = {}): ThreadDocument {
  return {
    source, sourceType: 'github', id: '1726', type: 'issue', title: 'Corpus',
    state: 'open', labels: [], author: 'jin', created: '2026-10-20T12:00:00Z',
    updated: '2026-10-24T12:00:00Z', linkedRefs: [], body: card, url: issueUrl,
    comments: [{ id: 'C1', url: rulingUrl, author: 'jin', created: '2026-10-24T12:00:00Z', body: ruling }],
    ...overrides,
  };
}

describe('decision parser', () => {
  it('extracts the verbatim owner ruling with its stated author, date and exact comment permalink', () => {
    const records = extractDecisions(thread(), owner);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      kind: 'decision', subject: 'corpus owner (#1726/#1175)', status: 'ruled',
      date: '2026-10-23', author: 'Ryan', quote: ruling, permalink: rulingUrl, sourceDid: owner,
      cardId: records[0].id, cardPermalink: issueUrl,
    });
    expect(records[0]).toMatchObject({ question: expect.stringContaining('Who owns'), status: 'ruled', date: '2026-10-23' });
  });

  it('keeps an unanswered card open regardless of the enclosing issue state', () => {
    expect(extractDecisions(thread({ state: 'closed', comments: [] }), owner)[0]).toMatchObject({
      status: 'open', date: '2026-10-20', author: 'jin', quote: card,
    });
  });

  it.each([
    'DECISION ruled c · corpus owner · use the source org — Ryan 2026-10-23',
    'ruled · corpus owner · c — use the source org — Ryan 2026-10-23',
    'ruled c · corpus owner · use the source org — Ryan 2026-10-23',
    '**DECISION ruled** · corpus owner · c — use the source org — Ryan 2026-10-23',
    '- DECISION ruled · corpus owner · c — use the source org — Ryan 2026-10-23',
  ])('handles explicit ruled formats: %s', body => {
    expect(extractDecisions(thread({ body, comments: [] }), owner)[0]).toMatchObject({
      subject: 'corpus owner', status: 'ruled', date: '2026-10-23', author: 'Ryan',
      quote: body,
    });
  });

  it('preserves a multiline card verbatim', () => {
    const body = '## DECISION · storage · Which store?\noptions a) SQLite b) Postgres\nrec: a';
    expect(extractDecisions(thread({ body, comments: [] }), owner)[0].quote).toBe(body);
  });

  it('preserves CRLF source evidence verbatim', () => {
    const body = 'DECISION · storage · Which store?\r\noptions a) SQLite b) Postgres';
    expect(extractDecisions(thread({ body, comments: [] }), owner)[0].quote).toBe(body);
  });

  it.each(['DECISION ruled', 'ruled'])('extracts %s inline rulings with parenthesized provenance', prefix => {
    const body = `${prefix} a (Ryan 2026-10-27, via Jin's rec on #3059/#3055) — #2021 stands alone and is not a reason to hold the epic.`;
    expect(extractDecisions(thread({ body, comments: [] }), owner)[0]).toMatchObject({
      status: 'ruled', author: 'Ryan', date: '2026-10-27', quote: body,
      subject: '#2021 stands alone and is not a reason to hold the epic.',
      choice: expect.stringContaining('a — #2021'),
    });
  });

  it('links the parent OUTCOME ruling that repeats its subject before its action', () => {
    const body = 'DECISION · #1726 OUTCOME · Which line governs?';
    const comment = { ...thread().comments[0], body: 'DECISION ruled a · #1726 OUTCOME replaced with the org-member line (the org case contains the solo case) · Ryan 2026-10-23 (Telegram)' };
    const records = extractDecisions(thread({ body, comments: [comment] }), owner);
    expect(records[1]).toMatchObject({ cardId: records[0].id, cardPermalink: issueUrl });
    expect(records[0]).toMatchObject({ status: 'ruled', date: '2026-10-23' });
  });

  it.each([
    'We ruled out a corpus owner change.',
    'The DECISION · corpus owner · is discussed later.',
    'DECISION making is hard',
    'DECISION · ',
    'DECISION · subject',
    'DECISION · subject · ',
    '> DECISION · corpus owner · What now?',
    '`DECISION · corpus owner · What now?`',
    '```text\nDECISION · corpus owner · What now?\n```',
    '~~~\nDECISION ruled · corpus owner · c\n~~~',
  ])('rejects prose, incomplete cards, quotes and fenced examples: %s', body => {
    expect(extractDecisions(thread({ body, comments: [] }), owner)).toEqual([]);
  });

  it('uses the source timestamp when a ruling has no valid explicit date', () => {
    for (const suffix of ['', ' — Ryan 2026-02-30', ' — Ryan 2026-99-99']) {
      expect(extractDecisions(thread({ body: `DECISION ruled · storage · a${suffix}`, comments: [] }), owner)[0].date).toBe('2026-10-20');
    }
  });

  it('does not guess a comment permalink or project local documents', () => {
    expect(extractDecisions(thread({ body: '', comments: [{ author: 'x', created: '2026-10-20', body: ruling }] }), owner)).toEqual([]);
    expect(extractDecisions(thread({ url: undefined }), owner)).toEqual([]);
    const local = thread({ sourceType: 'local' });
    expect(extractDecisions(local, owner)).toEqual([]);
    expect(projectDecisions(local, owner)).toEqual([local]);
    expect(extractDecisions(thread({ type: 'code' }), owner)).toEqual([]);
  });

  it('links only exact normalized subjects within one issue, refusing ambiguity', () => {
    const different = extractDecisions(thread({ body: 'DECISION · corpus ownership · Which?' }), owner);
    expect(different[1].cardId).toBeUndefined();
    const ambiguous = extractDecisions(thread({ body: `${card}\n\n${card}` }), owner);
    expect(ambiguous[2].cardId).toBeUndefined();
    expect(extractDecisions(thread({ body: '' }), owner)[0].cardId).toBeUndefined();
  });

  it('keeps the latest ruling date and leaves later cards open for an earlier ruling', () => {
    const earlier = extractDecisions(thread({
      created: '2026-10-25', comments: thread().comments,
    }), owner);
    expect(earlier[0].status).toBe('open');
    const later = extractDecisions(thread({
      comments: [...thread().comments, { id: 'C2', url: `${issueUrl}#issuecomment-2`, author: 'ryan', created: '2026-10-26', body: 'DECISION ruled · corpus owner · b — Ryan 2026-10-26' }],
    }), owner);
    expect(later[0]).toMatchObject({ status: 'ruled', date: '2026-10-26', choice: expect.stringContaining('b') });
  });
});

describe('decision ingestion and search API', () => {
  let engine: CorpusEngine;
  let dataDir: string;
  beforeEach(() => {
    vi.stubEnv('CORPUS_KERNEL_PUBLIC_KEY', kernelKey.publicKey);
    dataDir = mkdtempSync(join(tmpdir(), 'corpus-decisions-'));
    engine = new CorpusEngine({ dataDir, now: () => new Date('2026-10-30T12:00:00Z') });
  });
  afterEach(async () => {
    await Promise.resolve();
    engine.close();
    vi.unstubAllEnvs();
  });

  it('finds the #1726 owner ruling through kind=decision, excluding ordinary matching threads', async () => {
    engine.ingest(owner, [thread(), thread({ id: '2', body: 'corpus owner ordinary prose', comments: [] })]);
    const response = await engine.search(owner, { kind: 'decision', query: 'corpus owner' });
    expect(response.results).toHaveLength(2);
    const hit = response.results.find(result => result.permalink === rulingUrl)!;
    expect(hit).toMatchObject({ date: '2026-10-23', quote: ruling, sourceDid: owner, author: 'Ryan', status: 'ruled' });
    expect(hit.url).toBe(rulingUrl);
    expect(hit.evidence[0]).toContain(ruling);
    expect(hit.ageDays).toBeUndefined();
    expect(hit.attestationId).toBeTruthy();
    expect(engine.getAttestation(owner, hit.attestationId!).attestation).toMatchObject({ corpusDid: owner, threadCount: 4 });
    expect((await engine.search('did:imajin:other', { kind: 'decision', query: 'corpus owner' })).results).toEqual([]);
  });

  it('returns a computed age for open cards and uses BM25 even when semantic is requested', async () => {
    engine.ingest(owner, [thread({ comments: [] })]);
    const response = await engine.search(owner, { kind: 'decision', query: 'corpus owner', mode: 'semantic' });
    expect(response.mode).toBe('bm25');
    expect(response.results[0]).toMatchObject({ status: 'open', date: '2026-10-20', ageDays: 10 });
    expect((await engine.search(owner, { kind: 'decision', query: 'corpus owner', state: 'closed' })).results).toEqual([]);
  });

  it('updates edited comments without duplicate active records and retains old evidence hidden', async () => {
    const original = thread();
    engine.ingest(owner, [original]);
    const before = (await engine.search(owner, { kind: 'decision', query: 'corpus owner' })).results;
    const edited = thread({ comments: [{ ...original.comments[0], body: ruling.replace('keyed by source', 'scoped by repository') }] });
    engine.ingest(owner, [edited]);
    engine.ingest(owner, [edited]);
    const after = (await engine.search(owner, { kind: 'decision', query: 'corpus owner' })).results;
    expect(after).toHaveLength(2);
    expect(after.map(hit => hit.id).sort()).toEqual(before.map(hit => hit.id).sort());
    expect(after.find(hit => hit.permalink === rulingUrl)?.quote).toContain('scoped by repository');
    expect((await engine.search(owner, { kind: 'decision', query: 'keyed' })).results).toEqual([]);
    const db = new Database(join(dataDir, createHash('sha256').update(owner).digest('hex'), 'index.db'));
    expect(db.prepare("SELECT COUNT(*) AS count FROM threads WHERE thread_type = 'decision'").get()).toEqual({ count: 4 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM threads WHERE thread_type = 'decision' AND body = ?").get(ruling)).toEqual({ count: 1 });
    db.close();
    const store = new CorpusStore({ dataDir });
    const rows = store.getThreadsByPk(owner, [1, 2, 3, 4, 5, 6]);
    expect(rows.filter(row => row.decision)).toHaveLength(2);
    store.close();
    engine.ingest(owner, [thread({ body: '', comments: [] })]);
    expect((await engine.search(owner, { kind: 'decision', query: 'corpus owner' })).results).toEqual([]);
    expect(engine.status(owner).threadCount).toBe(1);
  });

  it('hides decisions when their source is removed', async () => {
    engine.ingest(owner, [thread()]);
    engine.deleteSource(owner, source);
    expect((await engine.search(owner, { kind: 'decision', query: 'corpus owner' })).results).toEqual([]);
  });

  it('never returns ordinary ref-pinned workspace documents for a decision query', async () => {
    engine.ingest(owner, [thread({ source: 'local:workspace', sourceType: 'local', type: 'doc', body: 'corpus owner', comments: [] })], 'sha1');
    const response = await engine.search(owner, { kind: 'decision', query: 'corpus owner', source: 'local:workspace', ref: 'sha1' });
    expect(response.results).toEqual([]);
    expect(response.mode).toBe('bm25');
  });

  it('filters kind over HTTP while preserving signed access boundaries', async () => {
    const app = createCorpusApp(engine);
    const path = `/corpus/${encodeURIComponent(owner)}`;
    const claim = (did = owner, scope: 'corpus:read' | 'corpus:write' = 'corpus:read') =>
      mintTestClaimHeader(kernelKey.privateKey, { did, scope, onBehalfOf: 'did:imajin:jin' });
    await request(app).post(`${path}/ingest`).set('Authorization', claim(owner, 'corpus:write')).send([thread()]).expect(200);
    const query = { kind: 'decision', query: 'corpus owner' };
    await request(app).post(`${path}/search`).send(query).expect(401);
    await request(app).post(`${path}/search`).set('Authorization', claim('did:imajin:other')).send(query).expect(403);
    await request(app).post(`${path}/ingest`).set('Authorization', claim()).send([thread()]).expect(403);
    const response = await request(app).post(`${path}/search`).set('Authorization', claim()).send(query).expect(200);
    expect(response.body.results).toEqual(expect.arrayContaining([expect.objectContaining({
      kind: 'decision', date: '2026-10-23', quote: ruling, permalink: rulingUrl, sourceDid: owner,
    })]));
    for (const kind of ['thread', '', null, 1, []]) {
      await request(app).post(`${path}/search`).set('Authorization', claim()).send({ ...query, kind }).expect(400);
    }
  });
});
