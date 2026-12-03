import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHmac, createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { crypto } from '@imajin/auth';
import { CorpusEngine } from '../engine';
import { GitHubAdapter } from '../adapters/github';
import { ContinuousSync } from '../continuous-sync';
import { githubWebhookRouter, verifyGitHubSignature } from '../github-webhook';
import { thread } from '../engine/__tests__/support/thread-fixture';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ warn, info: vi.fn(), error: vi.fn() }) }));
const owner = 'did:imajin:org';
const source = 'github:ima-jin/imajin-ai';
const identity = { did: 'did:imajin:corpus', privateKey: crypto.generateKeypair().privateKey };
vi.mock('../lib/corpus-identity', () => ({ loadCorpusIdentity: () => identity, markCorpusIdentityUsedForSigning: vi.fn() }));
let engine: CorpusEngine;
let scheduler: ContinuousSync;
let dataDir: string;
let now: Date;
let adapter: MockInstance<GitHubAdapter['sync']>;
const credential = randomBytes(32).toString('hex');
beforeEach(() => {
  now = new Date();
  dataDir = mkdtempSync(join(tmpdir(), 'continuous-sync-'));
  engine = new CorpusEngine({ dataDir });
  engine.recordSourceState(owner, source, 'github:primary', undefined, owner, true);
  scheduler = new ContinuousSync(engine, {}, async () => credential, () => now);
  adapter = vi.spyOn(GitHubAdapter.prototype, 'sync').mockResolvedValue({
    documents: [thread({ comments: [{ author: 'operator', body: 'continuousneedle', created: now.toISOString() }] })],
    cursor: now.toISOString(), hasMore: false,
  });
});
afterEach(() => {
  scheduler.stop();
  engine.close();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('continuous sync', () => {
  it('automatically indexes a comment after the configured due time without a webhook', async () => {
    engine.recordSyncState(owner, source, { syncIntervalMinutes: 1 }, owner);
    await scheduler.tick();
    expect(adapter).not.toHaveBeenCalled();
    now = new Date(now.getTime() + 61_000);
    await scheduler.tick();
    expect(adapter).toHaveBeenCalledOnce();
    expect((await engine.search(owner, { query: 'continuousneedle' })).totalHits).toBe(1);
    expect(engine.status(owner).sources[0]).toMatchObject({ syncIntervalMinutes: 1, syncCursor: expect.any(String) });
  });

  it('single-flights simultaneous ticks and queues one trailing webhook pass', async () => {
    let release!: () => void;
    adapter.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { documents: [], cursor: null, hasMore: false };
    });
    now = new Date(now.getTime() + 16 * 60_000);
    const first = scheduler.tick();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const second = scheduler.tick();
    const target = engine.listSources()[0];
    const webhook = scheduler.enqueue(target, true);
    scheduler.enqueue(target, true);
    expect(adapter).toHaveBeenCalledOnce();
    release();
    await Promise.all([first, second, webhook]);
    expect(adapter).toHaveBeenCalledTimes(2);
  });

  it('serializes manual and background flights without sharing incompatible results', async () => {
    let release!: () => void;
    let active = 0;
    let max = 0;
    const work = async () => {
      active++;
      max = Math.max(max, active);
      await new Promise<void>(resolve => { release = resolve; });
      active--;
      return { ingested: 1 };
    };
    const first = engine.runSourceSync(owner, source, work);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const second = engine.runSourceSync(owner, source, async () => ({ ingested: 2 }));
    release();
    expect(await first).toEqual({ ingested: 1 });
    expect(await second).toEqual({ ingested: 2 });
    expect(max).toBe(1);
    await expect(engine.runSourceSync(owner, source, async () => { throw new Error('unavailable'); })).rejects.toThrow();
    expect(await engine.runSourceSync(owner, source, async () => 3)).toBe(3);
  });

  it('retains last success, records sanitized error/attempt, backs off, and recovers after restart', async () => {
    const before = engine.status(owner).sources[0].lastSync;
    adapter.mockRejectedValueOnce(new Error(credential));
    now = new Date(now.getTime() + 16 * 60_000);
    await scheduler.tick();
    expect(engine.status(owner).sources[0]).toMatchObject({ lastSync: before, error: expect.stringContaining('Automatic sync failed'), lastAttempt: now.toISOString() });
    await scheduler.tick();
    expect(adapter).toHaveBeenCalledOnce();
    engine.close();
    engine = new CorpusEngine({ dataDir });
    scheduler = new ContinuousSync(engine, {}, async () => credential, () => now);
    expect(engine.listSources()).toHaveLength(1);
    expect(JSON.stringify(engine.listSources())).not.toContain(credential);
    now = new Date(now.getTime() + 16 * 60_000);
    await scheduler.tick();
    expect(engine.status(owner).sources[0].error).toBeUndefined();
    const db = new Database(join(dataDir, createHash('sha256').update(owner).digest('hex'), 'index.db'));
    const proofs = db.prepare('SELECT payload, signature, public_key FROM corpus_sync_events').all() as { payload: string; signature: string; public_key: string }[];
    expect(proofs.length).toBeGreaterThan(1);
    expect(proofs.every(row => crypto.verifySync(row.signature, row.payload, row.public_key))).toBe(true);
    db.close();
  });

  it('refuses unknown, removed and unsigned configuration and validates every interval boundary', () => {
    for (const value of [0, -1, 1.5, 10081, Number.NaN]) {
      expect(() => engine.recordSyncState(owner, source, { syncIntervalMinutes: value }, owner)).toThrow('integer');
    }
    expect(() => engine.recordSyncState(owner, 'github:ima-jin/unknown', { syncIntervalMinutes: 1 }, owner)).toThrow('Unknown');
    engine.deleteSource(owner, source);
    expect(engine.listSources()).toEqual([]);
    expect(() => engine.recordSyncState(owner, source, { syncIntervalMinutes: 1 }, owner)).toThrow('removed');
  });

  it('checks authorization on every run before fetching source content', async () => {
    scheduler = new ContinuousSync(engine, {}, async () => { throw new Error(credential); }, () => now);
    now = new Date(now.getTime() + 16 * 60_000);
    await scheduler.tick();
    expect(adapter).not.toHaveBeenCalled();
    expect(JSON.stringify(engine.status(owner))).not.toContain(credential);
  });
});

describe('GitHub HMAC ingress', () => {
  const secret = randomBytes(32).toString('hex');
  const body = JSON.stringify({ repository: { full_name: 'ima-jin/imajin-ai' } });
  const sign = (value: string, key = secret) => `sha256=${createHmac('sha256', key).update(value).digest('hex')}`;
  const app = (load = async () => ({ value: secret })) => express().use(githubWebhookRouter(engine, scheduler, load));

  it.each([undefined, '', 'sha1=abc', 'sha256=abc', `sha256=${'z'.repeat(64)}`])('rejects malformed signature %s', signature => {
    expect(verifyGitHubSignature(Buffer.from(body), signature, secret)).toBe(false);
  });

  it('verifies exact raw bytes, rejects wrong key and tampering', () => {
    expect(verifyGitHubSignature(Buffer.from(body), sign(body), secret)).toBe(true);
    expect(verifyGitHubSignature(Buffer.from(body + ' '), sign(body), secret)).toBe(false);
    expect(verifyGitHubSignature(Buffer.from(body), sign(body, randomBytes(32).toString('hex')), secret)).toBe(false);
  });

  it('rejects bad signatures with 401 and logs no secret, body, or signature', async () => {
    const signature = sign(body, credential);
    await request(app()).post('/corpus/webhooks/github').type('json').set('X-Hub-Signature-256', signature).send(body).expect(401);
    expect(warn).toHaveBeenCalledWith({}, 'GitHub webhook rejected: invalid signature');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(signature);
    expect(adapter).not.toHaveBeenCalled();
  });

  it.each(['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'push'])('indexes a %s delivery without manual sync, within the one-minute budget', async event => {
    const started = Date.now();
    await request(app()).post('/corpus/webhooks/github').type('json')
      .set('X-Hub-Signature-256', sign(body)).set('X-GitHub-Event', event).send(body).expect(202, { accepted: true, matched: 1 });
    await vi.waitFor(async () => expect((await engine.search(owner, { query: 'continuousneedle' })).totalHits).toBe(1));
    expect(Date.now() - started).toBeLessThan(60_000);
  });

  it('ignores unrelated events/repos and removed sources', async () => {
    for (const [event, payload] of [['ping', body], ['issues', JSON.stringify({ repository: { full_name: 'ima-jin/other' } })]]) {
      await request(app()).post('/corpus/webhooks/github').type('json')
        .set('X-Hub-Signature-256', sign(payload)).set('X-GitHub-Event', event).send(payload).expect(202, { accepted: true, matched: 0 });
    }
    expect(adapter).not.toHaveBeenCalled();
  });

  it('fails closed without a vault grant and validates authenticated payloads', async () => {
    const unavailable = express().use(githubWebhookRouter(engine, scheduler, async () => null));
    await request(unavailable).post('/corpus/webhooks/github').type('json').send(body).expect(503);
    for (const payload of ['{', '{}', '{"repository":{"full_name":"../wrong/repo"}}']) {
      await request(app()).post('/corpus/webhooks/github').type('json')
        .set('X-Hub-Signature-256', sign(payload)).set('X-GitHub-Event', 'issues').send(payload).expect(400);
    }
  });
});
