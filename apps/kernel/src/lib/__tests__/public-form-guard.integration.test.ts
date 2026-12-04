import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import type { SQL } from 'drizzle-orm';

const mocks = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/src/db', () => ({ get db() { return mocks.db; } }));
import { consumeFormBurst, guardPublicForm, renderFormToken } from '../public-form-guard';

const pg = new PGlite();
const database = drizzle(pg);
vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
beforeAll(async () => {
  vi.stubEnv('AUTH_PRIVATE_KEY', randomBytes(32).toString('hex'));
  await pg.exec(readFileSync('migrations/0238_alpha_submissions.sql', 'utf8'));
  await pg.exec(readFileSync('migrations/0242_public_form_guard.sql', 'utf8'));
  mocks.db = { execute: async (query: SQL) => (await database.execute(query)).rows };
});
afterAll(async () => { vi.unstubAllEnvs(); await pg.close(); });
describe('cross-process public form admission', () => {
  it('atomically limits the same domain under concurrent submissions, regardless of IP', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => consumeFormBurst('same.example')));
    expect(results.filter(Boolean)).toHaveLength(10);
    // A fresh adapter/process reads durable counters, not a local map.
    mocks.db = { execute: async (query: SQL) => (await database.execute(query)).rows };
    expect(await consumeFormBurst('same.example')).toBe(false);
    expect(await consumeFormBurst('another.example')).toBe(true);
  });
  it('limits globally even when every email domain rotates', async () => {
    const results = await Promise.all(Array.from({ length: 90 }, (_, index) => consumeFormBurst(`rotating-${index}.example`)));
    expect(results.filter(Boolean)).toHaveLength(78);
    expect(await consumeFormBurst('unseen.example')).toBe(false);
  });
  it('resets an expired window using the database clock and never stores emails or IPs', async () => {
    await pg.exec("UPDATE www.form_burst_buckets SET started_at = now() - interval '11 minutes'");
    expect(await consumeFormBurst('same.example')).toBe(true);
    const { rows } = await pg.query<{ key: string; attempts: number }>('SELECT key, attempts FROM www.form_burst_buckets');
    expect(rows.every(row => row.key === 'global' || /^domain:[a-f0-9]{64}$/.test(row.key))).toBe(true);
  });
  it('renders scoped tokens and flags too-fast submissions through the real adapter', async () => {
    const formToken = await renderFormToken('alpha');
    expect(await guardPublicForm('alpha', { formToken, website: '' }, 'test@fresh.example')).toBe('suspected_spam');
    expect(await guardPublicForm('subscribe', { formToken }, 'test@fresh.example')).toBe('suspected_spam');
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    expect(() => renderFormToken('alpha')).toThrow('unavailable');
    expect(() => guardPublicForm('alpha', {})).toThrow('unavailable');
  });
});
