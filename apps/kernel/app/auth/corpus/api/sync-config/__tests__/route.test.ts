import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '../route';
import { CorpusServiceError } from '@/src/lib/kernel/corpus-client';

const { auth, configure } = vi.hoisted(() => ({ auth: vi.fn(), configure: vi.fn() }));
vi.mock('@imajin/auth', () => ({
  requireAuth: auth,
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
  resolveComposedBy: (identity: { composedBy?: string }) => identity.composedBy,
}));
vi.mock('@/src/lib/kernel/corpus-client', async original => ({
  ...await original<typeof import('@/src/lib/kernel/corpus-client')>(), configureCorpusSync: configure,
}));
const source = 'github:ima-jin/imajin-ai';
const body = { source, syncIntervalMinutes: 1 };
const req = (value: unknown = body) => new NextRequest('http://localhost/auth/corpus/api/sync-config', { method: 'POST', body: JSON.stringify(value) });
beforeEach(() => {
  vi.clearAllMocks();
  auth.mockResolvedValue({ identity: { id: 'did:imajin:personal' } });
  configure.mockResolvedValue({ updated: true });
});
describe('sync interval operator boundary', () => {
  it.each([undefined, 'did:imajin:org'])('uses the verified acting identity %s', async actingAs => {
    auth.mockResolvedValue({ identity: { id: 'did:imajin:personal', actingAs } });
    expect((await POST(req())).status).toBe(200);
    expect(configure).toHaveBeenCalledWith(actingAs ?? 'did:imajin:personal', body,
      ...(actingAs ? [{ actorDid: 'did:imajin:personal' }] : []));
  });
  it.each([401, 403])('stops authentication or denied org context with %s', async status => {
    auth.mockResolvedValue({ error: 'Denied', status });
    expect((await POST(req())).status).toBe(status);
    expect(configure).not.toHaveBeenCalled();
  });
  it.each([null, {}, { ...body, source: '' }, { ...body, syncIntervalMinutes: '1' }, { ...body, syncIntervalMinutes: 0 },
    { ...body, syncIntervalMinutes: 10081 }, { ...body, syncIntervalMinutes: 1.5 }, { ...body, ownerDid: 'did:imajin:other' }])('rejects invalid input %j', async value => {
    expect((await POST(req(value))).status).toBe(400);
    expect(configure).not.toHaveBeenCalled();
  });
  it('rejects malformed JSON', async () => {
    expect((await POST(new NextRequest('http://localhost', { method: 'POST', body: '{' }))).status).toBe(400);
  });
  it('preserves permission refusal and does not disclose unexpected errors', async () => {
    configure.mockRejectedValueOnce(new CorpusServiceError(403, 'Grant required'));
    expect((await POST(req())).status).toBe(403);
    configure.mockRejectedValueOnce(new Error('private failure'));
    const response = await POST(req());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Could not update sync interval' });
  });
});
