import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mock = vi.hoisted(() => ({
  auth: vi.fn(), effective: vi.fn(), orgAdmin: vi.fn(), transaction: vi.fn(), limit: vi.fn(),
  connect: vi.fn(), status: vi.fn(), revoke: vi.fn(), read: vi.fn(), webhook: vi.fn(),
}));
vi.mock('@imajin/auth', () => ({
  requireAuth: mock.auth, resolveEffectiveDid: mock.effective,
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@/src/db', () => ({ db: { transaction: mock.transaction } }));
vi.mock('@/src/lib/kernel/org-held-connection-policy', () => ({ authorizeOrgConnectionAdmin: mock.orgAdmin }));
vi.mock('@imajin/config', () => ({ rateLimit: mock.limit, getClientIP: () => '127.0.0.1' }));
vi.mock('@/src/lib/kernel/cors', () => ({ corsHeaders: () => ({}), corsOptions: () => new Response(null, { status: 204 }) }));
vi.mock('../service', () => ({
  connect: mock.connect, connectionStatus: mock.status, revoke: mock.revoke,
  readInventory: mock.read, receiveWebhook: mock.webhook,
}));

import { GET, POST, DELETE, OPTIONS } from '../../../../app/tailscale/api/seal/route';
import { GET as inventory } from '../../../../app/tailscale/api/inventory/route';
import { POST as webhook } from '../../../../app/tailscale/api/webhook/route';
import { boundedBody } from '../routes';
import { TailscaleError } from '../protocol';

const human = { id: 'did:imajin:human', scope: 'actor', subtype: 'human' };
const org = 'did:imajin:org';
const request = (path = '/tailscale/api/seal', method = 'GET', body?: string, headers?: Record<string, string>) =>
  new NextRequest(`https://kernel.test${path}`, { method, ...(body === undefined ? {} : { body }), headers });

beforeEach(() => {
  vi.resetAllMocks();
  mock.auth.mockResolvedValue({ identity: human });
  mock.effective.mockResolvedValue({ ok: true, effectiveDid: human.id });
  mock.transaction.mockImplementation(async fn => fn({}));
  mock.limit.mockReturnValue({ limited: false, retryAfter: 0 });
  mock.connect.mockResolvedValue({ sealed: true, credentialPending: false });
  mock.status.mockResolvedValue({ secretSealed: false, stale: true });
  mock.revoke.mockResolvedValue({ revoked: true, stale: true });
  mock.read.mockResolvedValue({ devices: [], stale: true });
  mock.webhook.mockResolvedValue({ refreshed: true });
});

describe('management authority and acting identity', () => {
  it.each([undefined, org])('connects, reads and revokes under verified acting identity %s', async actingAs => {
    mock.auth.mockResolvedValue({ identity: { ...human, actingAs, actingAsRole: actingAs ? 'admin' : undefined } });
    const expectedDid = actingAs ?? human.id;
    expect((await POST(request(undefined, 'POST', '{}'))).status).toBe(201);
    expect(mock.connect).toHaveBeenCalledWith(expectedDid, {});
    const status = await GET(request());
    expect(status.status).toBe(200);
    expect(status.headers.get('cache-control')).toBe('no-store');
    expect(mock.status).toHaveBeenCalledWith(expectedDid);
    expect((await DELETE(request(undefined, 'DELETE'))).status).toBe(200);
    expect(mock.revoke).toHaveBeenCalledWith(expectedDid);
    expect(mock.auth).toHaveBeenCalledWith(expect.anything(), { sessionOnly: true, service: 'connections' });
    if (actingAs) expect(mock.orgAdmin).toHaveBeenCalledWith({}, { actorDid: human.id, orgDid: org });
  });
  it.each([401, 403])('denies auth status %s before any read or mutation', async status => {
    mock.auth.mockResolvedValue({ error: 'Denied', status });
    for (const [handler, method] of [[GET, 'GET'], [POST, 'POST'], [DELETE, 'DELETE']] as const) {
      expect((await handler(request(undefined, method, method === 'POST' ? '{}' : undefined))).status).toBe(status);
    }
    expect(mock.connect).not.toHaveBeenCalled();
    expect(mock.status).not.toHaveBeenCalled();
    expect(mock.revoke).not.toHaveBeenCalled();
  });
  it.each([
    { ...human, subtype: 'agent' }, { ...human, scope: 'service' }, { ...human, actingFor: org },
    { ...human, actingAs: org, actingAsRole: 'member' },
  ])('denies non-human/delegated/non-admin management without fallback', async identity => {
    mock.auth.mockResolvedValue({ identity });
    expect((await POST(request(undefined, 'POST', '{}'))).status).toBe(403);
    expect(mock.connect).not.toHaveBeenCalled();
  });
  it.each(['authorization', 'x-app-did', 'x-app-authorization', 'x-acting-for'])('denies %s management header', async header => {
    expect((await POST(request(undefined, 'POST', '{}', { [header]: 'unsupported' }))).status).toBe(403);
    expect(mock.connect).not.toHaveBeenCalled();
  });
  it('fails closed when live org standing cannot be established', async () => {
    mock.auth.mockResolvedValue({ identity: { ...human, actingAs: org, actingAsRole: 'admin' } });
    mock.orgAdmin.mockRejectedValue(new Error('unavailable'));
    expect((await DELETE(request(undefined, 'DELETE'))).status).toBe(503);
    expect(mock.revoke).not.toHaveBeenCalled();
  });
  it('rejects slots rather than falling back to the principal config', async () => {
    expect((await POST(request('/tailscale/api/seal?slot=other', 'POST', '{}'))).status).toBe(400);
    expect(mock.connect).not.toHaveBeenCalled();
  });
});

describe('validation and redaction', () => {
  it('has CORS preflight', async () => {
    expect((await OPTIONS(request(undefined, 'OPTIONS'))).status).toBe(204);
  });
  it('refuses malformed, absent and oversized streamed bodies', async () => {
    expect((await POST(request(undefined, 'POST', '{'))).status).toBe(400);
    expect((await POST(request(undefined, 'POST'))).status).toBe(400);
    expect((await POST(request(undefined, 'POST', 'x'.repeat(16_385)))).status).toBe(413);
    expect(mock.connect).not.toHaveBeenCalled();
  });
  it('uses actual streamed byte counts and cancels oversized streams', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(5)); controller.enqueue(new Uint8Array(6)); },
      cancel,
    });
    const req = { body: stream } as Request;
    await expect(boundedBody(req, 10)).rejects.toMatchObject({ status: 413 });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('rate limits connect and webhook before invoking services', async () => {
    mock.limit.mockReturnValue({ limited: true });
    expect((await POST(request(undefined, 'POST', '{}'))).status).toBe(429);
    expect((await webhook(request('/tailscale/api/webhook?principal=did:imajin:owner', 'POST', '[]'))).status).toBe(429);
    expect(mock.connect).not.toHaveBeenCalled();
    expect(mock.webhook).not.toHaveBeenCalled();
  });
  it('does not return unexpected error details and preserves only safe protocol errors', async () => {
    mock.connect.mockRejectedValueOnce(new Error('untrusted provider content'));
    const response = await POST(request(undefined, 'POST', '{}'));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Tailscale operation unavailable' });
    mock.connect.mockRejectedValueOnce(new TailscaleError(400, 'A tailnet name is required'));
    expect((await POST(request(undefined, 'POST', '{}'))).status).toBe(400);
  });
});

describe('inventory and webhook routes', () => {
  it.each([human.id, org])('reads only the effective principal %s with app scope and service gate', async effectiveDid => {
    mock.effective.mockResolvedValue({ ok: true, effectiveDid });
    expect((await inventory(request('/tailscale/api/inventory'))).status).toBe(200);
    expect(mock.read).toHaveBeenCalledWith(effectiveDid);
    expect(mock.effective).toHaveBeenCalledWith(expect.anything(), { scope: 'tailscale:read', service: 'connections' });
  });
  it.each([401, 403])('enforces inventory transport auth %s', async status => {
    mock.effective.mockResolvedValue({ ok: false, error: 'Denied', status });
    expect((await inventory(request('/tailscale/api/inventory'))).status).toBe(status);
    expect(mock.read).not.toHaveBeenCalled();
  });
  it('refuses cross-principal or slot selectors', async () => {
    expect((await inventory(request('/tailscale/api/inventory?principal=someone-else'))).status).toBe(400);
    expect(mock.read).not.toHaveBeenCalled();
  });
  it.each(['', '?principal=../other', '?principal=not-a-did'])('refuses invalid webhook principal %s', async query => {
    expect((await webhook(request(`/tailscale/api/webhook${query}`, 'POST', '[]'))).status).toBe(400);
    expect(mock.webhook).not.toHaveBeenCalled();
  });
  it('passes the unmodified body and signature to the principal-bound verifier', async () => {
    const body = '[ ]\n';
    const req = request(`/tailscale/api/webhook?principal=${org}`, 'POST', body, { 'Tailscale-Webhook-Signature': 'test-header' });
    expect((await webhook(req)).status).toBe(200);
    expect(mock.webhook).toHaveBeenCalledWith(org, body, 'test-header');
  });
  it('preserves invalid-signature status from verifier and bounds webhook bodies', async () => {
    mock.webhook.mockRejectedValueOnce(new TailscaleError(401, 'Invalid webhook signature'));
    expect((await webhook(request(`/tailscale/api/webhook?principal=${org}`, 'POST', '[]'))).status).toBe(401);
    mock.webhook.mockClear();
    expect((await webhook(request(`/tailscale/api/webhook?principal=${org}`, 'POST', 'x'.repeat(262_145)))).status).toBe(413);
    expect(mock.webhook).not.toHaveBeenCalled();
  });
});
