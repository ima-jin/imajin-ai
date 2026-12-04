import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { NextRequest } from 'next/server';
import * as schema from '@/src/db/schemas/www';

const mocks = vi.hoisted(() => ({ db: null as unknown, guard: vi.fn(), settle: vi.fn(), mail: vi.fn(), notify: vi.fn() }));
vi.mock('@/src/db', async () => ({ ...await import('@/src/db/schemas/www'), get db() { return mocks.db; } }));
vi.mock('@/src/lib/public-form-guard', () => ({ guardPublicForm: mocks.guard }));
vi.mock('@imajin/config', () => ({ settleFormResponse: mocks.settle }));
vi.mock('@/src/lib/mail/send', () => ({ sendKernelEmail: mocks.mail }));
vi.mock('@imajin/notify', () => ({ notify: { send: mocks.notify } }));
import { POST } from '../route';
import { GET as subscriptionStatus, PATCH as toggle } from '../status/route';

const pg = new PGlite();
const database = drizzle(pg, { schema });
const request = (body: unknown) => new Request('http://localhost/api/subscribe', { method: 'POST', body: JSON.stringify(body) });
vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
beforeAll(async () => {
  mocks.db = database;
  await pg.exec(readFileSync('migrations/0238_alpha_submissions.sql', 'utf8'));
  await pg.exec(readFileSync('migrations/0242_public_form_guard.sql', 'utf8'));
  const baseline = readFileSync('migrations/0001_kernel_baseline.sql', 'utf8');
  for (const table of ['contacts', 'mailing_lists', 'subscriptions']) {
    await pg.exec(baseline.match(new RegExp(`CREATE TABLE www\\.${table} \\([\\s\\S]*?\\n\\);`))![0]);
  }
  await pg.exec(`CREATE UNIQUE INDEX ON www.contacts (email);
    CREATE UNIQUE INDEX ON www.mailing_lists (slug);
    CREATE UNIQUE INDEX ON www.subscriptions (contact_id, mailing_list_id);`);
});
beforeEach(() => { vi.clearAllMocks(); mocks.guard.mockResolvedValue('ok'); });
afterAll(async () => { await pg.close(); });
describe('guarded public subscribe', () => {
  it('records real intake without emailing, preserves verified contacts and deduplicates enrollment', async () => {
    const input = { email: ' Person@Example.com ', source: 'subscribe-direct', formToken: 'rendered', website: '' };
    const response = await POST(request(input));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, message: 'Thank you — your request has been received.' });
    expect(mocks.guard).toHaveBeenCalledWith('subscribe', expect.objectContaining({ email: 'person@example.com' }), 'person@example.com');
    await pg.exec("UPDATE www.contacts SET is_verified = true WHERE email = 'person@example.com'");
    await POST(request(input));
    expect((await database.select().from(schema.contacts))).toHaveLength(1);
    expect((await database.select().from(schema.subscriptions))).toHaveLength(1);
    expect((await database.select().from(schema.contacts))[0].isVerified).toBe(true);
    expect(mocks.mail).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it('stores suspicious attempts as flagged intake only, with the identical response and no notifications', async () => {
    mocks.guard.mockResolvedValue('suspected_spam');
    const response = await POST(request({ email: 'spam@other.example', website: 'bot' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ success: true, message: 'Thank you — your request has been received.' });
    const intake = await database.select().from(schema.publicFormSubmissions);
    expect(intake.at(-1)).toMatchObject({ status: 'suspected_spam', scope: 'subscribe', payload: { email: 'spam@other.example' } });
    expect((await database.select().from(schema.contacts))).toHaveLength(1);
    expect(mocks.mail).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.settle).toHaveBeenCalledOnce();
  });
  it.each([{}, null, { email: 1 }, { email: 'invalid' }, { email: 'a@b.example', source: 1 },
    { email: 'a@b.example', source: 'x'.repeat(201) }, { email: 'x'.repeat(255) }])('rejects invalid fields %j', async body => {
    expect((await POST(request(body))).status).toBe(400);
    expect(mocks.guard).not.toHaveBeenCalled();
  });
  it('bounds actual request bytes and rejects malformed bodies', async () => {
    for (const body of ['{', 'x'.repeat(17000)]) {
      expect((await POST(new Request('http://localhost/api/subscribe', { method: 'POST', body }))).status).toBe(400);
    }
  });
  it('guards the alternate subscription write endpoint and never trusts an asserted email as verified', async () => {
    const body = { email: 'toggle@example.com', subscribed: true, formToken: 'rendered', website: '' };
    const req = (input = body) => new NextRequest('http://localhost/api/subscribe/status', { method: 'PATCH', body: JSON.stringify(input) });
    expect(await (await toggle(req())).json()).toEqual({ subscribed: true });
    const rows = await database.select().from(schema.contacts);
    expect(rows.find(row => row.email === body.email)?.isVerified).toBe(false);
    mocks.guard.mockResolvedValue('suspected_spam');
    expect(await (await toggle(req({ ...body, subscribed: false }))).json()).toEqual({ subscribed: false });
    expect(await (await subscriptionStatus(new NextRequest(`http://localhost/api/subscribe/status?email=${body.email}`))).json()).toEqual({ subscribed: true });
    const intake = await database.select().from(schema.publicFormSubmissions);
    expect(intake.at(-1)).toMatchObject({ scope: 'subscribe-status', status: 'suspected_spam' });
  });
  it('validates the alternate endpoint and fails closed on admission failure', async () => {
    for (const body of ['{', JSON.stringify({ email: 'invalid', subscribed: true }), JSON.stringify({ email: 'person@example.com', subscribed: 'true' })]) {
      expect((await toggle(new NextRequest('http://localhost/api/subscribe/status', { method: 'PATCH', body }))).status).toBe(400);
    }
    mocks.guard.mockRejectedValue(new Error('private detail'));
    const response = await toggle(new NextRequest('http://localhost/api/subscribe/status', {
      method: 'PATCH', body: JSON.stringify({ email: 'toggle@example.com', subscribed: true }),
    }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private detail');
  });
  it('does not expose quota/database errors or silently admit on failure', async () => {
    mocks.guard.mockRejectedValue(new Error('private detail'));
    const response = await POST(request({ email: 'person@example.com' }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private detail');
  });
});
