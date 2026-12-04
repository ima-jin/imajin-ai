import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { alphaSubmissions } from '@/src/db/schemas/www';
import { attestations } from '@/src/db/schemas/auth';
import { ALPHA_INTENTS } from '../contract';

const mocks = vi.hoisted(() => ({ db: null as unknown, send: vi.fn(), operator: vi.fn(), audit: vi.fn() }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/www'), ...await import('@/src/db/schemas/auth'), get db() { return mocks.db; },
}));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: mocks.audit }));
vi.mock('@imajin/notify', () => ({ notify: { send: mocks.send } }));
vi.mock('@/src/lib/notify/operator-approvals', () => ({ getOperatorDid: mocks.operator }));
import { listAlphaSubmissions, storeAlphaSubmission, triageAlphaSubmissions } from '../store';

const pg = new PGlite();
const database = drizzle(pg);
const valid = { name: 'Example Person', email: 'person@example.com', company: 'Example', purpose: 'Book travel.' };
vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
beforeAll(async () => {
  mocks.db = database;
  const migration = readFileSync(resolve('migrations/0238_alpha_submissions.sql'), 'utf8');
  await pg.exec(migration);
  await pg.exec(migration);
  const guardMigration = readFileSync(resolve('migrations/0242_public_form_guard.sql'), 'utf8');
  await pg.exec(guardMigration);
  await pg.exec(guardMigration);
  await pg.exec('CREATE SCHEMA auth');
  const baseline = readFileSync(resolve('migrations/0001_kernel_baseline.sql'), 'utf8');
  await pg.exec(baseline.match(/CREATE TABLE auth\.attestations \([\s\S]*?\n\);/)![0]);
});
beforeEach(() => { vi.clearAllMocks(); mocks.operator.mockResolvedValue('operator'); mocks.send.mockResolvedValue(undefined); });
afterAll(async () => { await pg.close(); });

describe('alpha migration and store', () => {
  it('maps bounded columns, defaults and indexes to the idempotent SQL migration', async () => {
    const config = getTableConfig(alphaSubmissions);
    expect(config.schema).toBe('www');
    expect(config.name).toBe('alpha_submissions');
    expect(config.indexes.map(index => index.config.name)).toEqual(['idx_alpha_submissions_created', 'idx_alpha_submissions_intent_created', 'idx_alpha_submissions_status_created']);
    expect(config.checks.map(check => check.name)).toEqual(['alpha_submissions_intent_check', 'alpha_submissions_status_check']);
    expect(alphaSubmissions.id.primary).toBe(true);
    expect(config.columns.every(column => column.notNull)).toBe(true);
    expect(alphaSubmissions.name.getSQLType()).toBe('varchar(120)');
    expect(alphaSubmissions.email.getSQLType()).toBe('varchar(254)');
    expect(alphaSubmissions.company.getSQLType()).toBe('varchar(200)');
    expect(alphaSubmissions.purpose.getSQLType()).toBe('varchar(1000)');
    expect(alphaSubmissions.createdAt.hasDefault).toBe(true);
    const columns = await pg.query<{ column_name: string; character_maximum_length: number }>(
      "SELECT column_name, character_maximum_length FROM information_schema.columns WHERE table_schema='www' AND table_name='alpha_submissions'",
    );
    expect(columns.rows).toContainEqual(expect.objectContaining({ column_name: 'purpose', character_maximum_length: 1000 }));
  });
  it('persists each intent and notifies only the configured operator without any submitted content', async () => {
    for (const intent of ALPHA_INTENTS) await storeAlphaSubmission({ ...valid, intent });
    const page = await listAlphaSubmissions(undefined, 0);
    expect(page.submissions).toHaveLength(4);
    expect(page.hasMore).toBe(false);
    expect(mocks.send).toHaveBeenCalledTimes(4);
    for (const [notification] of mocks.send.mock.calls) {
      expect(notification).toEqual({
        to: 'operator', scope: 'alpha.submitted', title: 'New alpha request',
        body: 'A new alpha request is available on /jin.', data: { url: '/jin#alpha-submissions' },
      });
    }
    expect(JSON.stringify(mocks.send.mock.calls)).not.toContain(valid.email);
    expect(JSON.stringify(mocks.send.mock.calls)).not.toContain(valid.purpose);
  });
  it('orders by newest timestamp then ID, filters all intents and paginates without discarding history', async () => {
    await database.insert(alphaSubmissions).values(Array.from({ length: 53 }, (_, index) => ({
      ...valid, company: `page-${index}`, intent: 'demo' as const,
      createdAt: new Date(Date.UTC(2030, 0, 1, 0, 0, index)),
    })));
    const first = await listAlphaSubmissions('demo', 0);
    expect(first.submissions).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    expect(first.submissions[0].company).toBe('page-52');
    expect(first.submissions.at(-1)?.company).toBe('page-3');
    const next = await listAlphaSubmissions('demo', 50);
    expect(next.submissions).toHaveLength(4);
    expect(next.hasMore).toBe(false);
    expect(next.submissions[0].company).toBe('page-2');
    for (const intent of ALPHA_INTENTS) {
      const filtered = await listAlphaSubmissions(intent, 0);
      expect(filtered.submissions.every(row => row.intent === intent)).toBe(true);
      expect(filtered.submissions.length).toBeGreaterThan(0);
    }
  });
  it('preserves a stored request through notification failures or missing operator configuration', async () => {
    mocks.send.mockRejectedValue(new Error('notification offline'));
    await expect(storeAlphaSubmission({ ...valid, company: 'notify-failed', intent: 'tester' })).resolves.toBeUndefined();
    mocks.operator.mockResolvedValue(null);
    await storeAlphaSubmission({ ...valid, company: 'unconfigured', intent: 'tester' });
    expect(mocks.send).toHaveBeenCalledOnce();
    const page = await listAlphaSubmissions('tester', 0);
    expect(page.submissions.some(row => row.company === 'notify-failed')).toBe(true);
    expect(page.submissions.some(row => row.company === 'unconfigured')).toBe(true);
  });
  it('stores suspected spam without resolving or notifying the operator and hides it by default', async () => {
    await storeAlphaSubmission({ ...valid, company: 'quarantined', intent: 'tester' }, 'suspected_spam');
    expect(mocks.operator).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect((await listAlphaSubmissions(undefined, 0)).submissions.some(row => row.company === 'quarantined')).toBe(false);
    expect((await listAlphaSubmissions('tester', 0, true)).submissions.find(row => row.company === 'quarantined')?.status).toBe('suspected_spam');
  });
  it('marks spam and deletes real rows atomically with a retained PII-free audit', async () => {
    mocks.audit.mockImplementation(async params => ({
      ...params, id: crypto.randomUUID(), issuerDid: 'did:imajin:node', signature: 'signed-fixture',
      issuedAt: new Date(), attestationStatus: null,
    }));
    const rows = await database.insert(alphaSubmissions).values([
      { ...valid, company: 'triage-one', intent: 'partner' }, { ...valid, company: 'triage-two', intent: 'partner' },
    ]).returning();
    const ids = rows.map(row => row.id);
    expect(await triageAlphaSubmissions(ids, 'mark_spam', 'operator')).toBe(2);
    expect((await listAlphaSubmissions('partner', 0)).submissions.some(row => ids.includes(row.id))).toBe(false);
    expect(await triageAlphaSubmissions(ids, 'delete', 'operator')).toBe(2);
    expect((await listAlphaSubmissions('partner', 0, true)).submissions.some(row => ids.includes(row.id))).toBe(false);
    const audits = await database.select().from(attestations);
    expect(audits).toHaveLength(2);
    expect(audits.at(-1)?.payload).toEqual({ action: 'delete', ids: [...ids].sort(), actor: 'operator' });
    expect(JSON.stringify(audits)).not.toContain(valid.email);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(await triageAlphaSubmissions(ids, 'delete', 'operator')).toBe(0);
    expect(mocks.audit).toHaveBeenCalledTimes(2);
  });
  it('rolls back deletion or marking when the signed audit cannot be prepared', async () => {
    const [row] = await database.insert(alphaSubmissions).values({ ...valid, company: 'rollback', intent: 'tester' }).returning();
    mocks.audit.mockRejectedValue(new Error('signer unavailable'));
    for (const action of ['delete', 'mark_spam'] as const) {
      await expect(triageAlphaSubmissions([row.id], action, 'operator')).rejects.toThrow('signer unavailable');
      expect((await listAlphaSubmissions('tester', 0)).submissions.some(item => item.id === row.id)).toBe(true);
    }
  });
  it('keeps database constraints when a caller bypasses validation', async () => {
    for (const values of [{ ...valid, intent: 'signup' }, { ...valid, intent: 'tester', purpose: 'x'.repeat(1001) }]) {
      await expect(database.insert(alphaSubmissions).values(values as typeof alphaSubmissions.$inferInsert)).rejects.toThrow();
    }
  });
});
