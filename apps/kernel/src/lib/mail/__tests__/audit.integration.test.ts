import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, is, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { NextRequest } from 'next/server';
import { crypto } from '@imajin/auth';
import { attestations, onboardTokens } from '@/src/db/schemas/auth';
import { mailAuditOutbox } from '@/src/db/schemas/mail';

const state = vi.hoisted(() => ({ db: null as unknown, chain: vi.fn(), send: vi.fn() }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'),
  ...await import('@/src/db/schemas/mail'),
  invites: (await import('@/src/db/schemas/connections')).invitesInConnections,
  get db() { return state.db; },
}));
vi.mock('@/src/lib/auth/dfos', () => ({ createAttestationEntry: state.chain }));
vi.mock('@imajin/email', () => ({ sendEmail: state.send }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: async () => 'did:imajin:test-node' }));
vi.mock('../resolver', () => ({
  resolveMailSenderContext: async () => ({ sender: { from: 'Signin <signin@imajin.ai>' } }),
}));
import { POST } from '@/app/auth/api/onboard/route';
import { chainMailAudit, retryMailAudits } from '../audit';

const pg = new PGlite();
const database = drizzle(pg);
beforeAll(async () => {
  state.db = database;
  vi.stubEnv('AUTH_PRIVATE_KEY', crypto.generateKeypair().privateKey);
  vi.stubEnv('APP_URL', 'https://kernel.test');
  await pg.exec('CREATE SCHEMA kernel; CREATE SCHEMA auth;');
  const migration = readFileSync(new URL('../../../../../../migrations/0241_mail_audit_outbox.sql', import.meta.url), 'utf8');
  await pg.exec(migration);
  await pg.exec(migration);
  const dialect = new PgDialect();
  for (const table of [attestations, onboardTokens]) {
    const config = getTableConfig(table);
    const columns = config.columns.map(c => {
      const value = is(c.default, SQL) ? dialect.sqlToQuery(c.default).sql : `'${String(c.default)}'`;
      return `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}${c.notNull ? ' NOT NULL' : ''}${c.default === undefined ? '' : ` DEFAULT ${value}`}`;
    });
    await pg.exec(`CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(',')})`);
  }
});
afterAll(async () => { vi.unstubAllEnvs(); await pg.close(); });

describe('delivered mail audit persistence', () => {
  it('returns 200 pending with a retry row, then chains on recovery without sending twice', async () => {
    state.send.mockResolvedValue({ success: true, messageId: 'private-provider-id' });
    state.chain.mockResolvedValue(false);
    const response = await POST(new NextRequest('https://kernel.test/auth/api/onboard', {
      method: 'POST', body: JSON.stringify({ email: 'audit@example.test' }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: true, audit: 'pending', expiresInSeconds: 900 });
    const [pending] = await database.select().from(mailAuditOutbox);
    expect(pending).toMatchObject({ deliveredAt: expect.any(Date), chainedAt: null, attempts: 1 });
    expect(JSON.stringify(pending)).not.toContain('audit@example.test');
    expect(JSON.stringify(pending)).not.toContain('token=');
    const [signed] = await database.select().from(attestations);
    expect(signed.id).toBe(pending.attestation.id);
    // A later tick reloads persisted work within the bounded retry budget.
    await database.update(mailAuditOutbox).set({ nextAttemptAt: new Date(0) }).where(eq(mailAuditOutbox.id, pending.id));
    expect(await retryMailAudits()).toEqual({ attempted: 1, chained: 0 });
    state.chain.mockResolvedValue(true);
    await database.update(mailAuditOutbox).set({ nextAttemptAt: new Date(0) }).where(eq(mailAuditOutbox.id, pending.id));
    expect(await retryMailAudits()).toEqual({ attempted: 1, chained: 1 });
    expect(await retryMailAudits()).toEqual({ attempted: 0, chained: 0 });
    const [done] = await database.select().from(mailAuditOutbox);
    expect(done).toMatchObject({ chainedAt: expect.any(Date), attempts: 3 });
    expect(await database.select().from(attestations)).toHaveLength(1);
    expect(state.send).toHaveBeenCalledOnce();
    expect(state.chain.mock.calls[2][0]).toEqual(state.chain.mock.calls[0][0]);
  });
  it('never chains an unconfirmed delivery or an already-chained row', async () => {
    const [existing] = await database.select().from(mailAuditOutbox);
    await database.insert(mailAuditOutbox).values({ id: 'unconfirmed', attestation: existing.attestation });
    const count = state.chain.mock.calls.length;
    expect(await chainMailAudit('unconfirmed')).toBe(false);
    expect(await chainMailAudit(existing.id)).toBe(false);
    expect(state.chain).toHaveBeenCalledTimes(count);
    expect(state.send).toHaveBeenCalledOnce();
  });
  it('does not retry a leased row and retains work when chaining throws', async () => {
    const [existing] = await database.select().from(mailAuditOutbox);
    await database.insert(mailAuditOutbox).values({
      id: 'throws', attestation: existing.attestation, deliveredAt: new Date(),
    });
    state.chain.mockRejectedValueOnce(new Error('relay unavailable'));
    expect(await retryMailAudits()).toEqual({ attempted: 1, chained: 0 });
    expect(await retryMailAudits()).toEqual({ attempted: 0, chained: 0 });
    const [pending] = await database.select().from(mailAuditOutbox).where(eq(mailAuditOutbox.id, 'throws'));
    expect(pending.chainedAt).toBeNull();
    expect(pending.attempts).toBe(1);
    expect(state.send).toHaveBeenCalledOnce();
  });
  it('stops at eight durable attempts without deleting the failed audit or resending mail', async () => {
    const [existing] = await database.select().from(mailAuditOutbox);
    await database.insert(mailAuditOutbox).values({
      id: 'exhausted', attestation: existing.attestation, deliveredAt: new Date(),
      attempts: 8, nextAttemptAt: new Date(0),
    });
    const count = state.chain.mock.calls.length;
    expect(await chainMailAudit('exhausted')).toBe(false);
    expect(await retryMailAudits()).toEqual({ attempted: 0, chained: 0 });
    expect(state.chain).toHaveBeenCalledTimes(count);
    const [row] = await database.select().from(mailAuditOutbox).where(eq(mailAuditOutbox.id, 'exhausted'));
    expect(row).toMatchObject({ attempts: 8, chainedAt: null, deliveredAt: expect.any(Date) });
    expect(state.send).toHaveBeenCalledOnce();
  });
});
