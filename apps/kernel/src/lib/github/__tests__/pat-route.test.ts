import { randomBytes } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';

const { auth, seal, read, create, record, list, status } = vi.hoisted(() => ({
  auth: vi.fn(), seal: vi.fn(), read: vi.fn(), create: vi.fn(), record: vi.fn(), list: vi.fn(), status: vi.fn(),
}));
vi.mock('@imajin/auth', () => ({
  requireAuth: auth, resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('../connector', () => ({ sealPat: seal }));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({
  readConnectorRegistration: read, createConnectorConnection: create,
  recordConnectorRegistration: record, listConnectorRegistrations: list,
}));
vi.mock('@/src/lib/vault/field-status', () => ({ vaultFieldStatus: status }));
import { GET, POST } from '@/app/github/api/pats/route';

const request = (body: unknown) => new Request('https://kernel.test/github/api/pats', { method: 'POST', body: JSON.stringify(body) });
beforeEach(() => {
  vi.resetAllMocks();
  auth.mockResolvedValue({ identity: { id: 'did:imajin:human', subtype: 'human' } });
});
it.each([undefined, 'did:imajin:org'])('seals a second labelled PAT under the verified acting owner %s', async actingAs => {
  auth.mockResolvedValue({ identity: { id: 'did:imajin:human', subtype: 'human', actingAs } });
  const token = randomBytes(32).toString('hex');
  const response = await POST(request({ label: 'agent-two', token }));
  expect(response.status).toBe(201);
  expect(auth).toHaveBeenCalledWith(expect.any(Request), { service: 'github' });
  expect(seal).toHaveBeenCalledWith(actingAs ?? 'did:imajin:human', token, 'agent-two');
  expect(create).toHaveBeenCalledWith(actingAs ?? 'did:imajin:human', 'github', 'agent-two', 'agent-two');
  expect(record).toHaveBeenCalledWith({
    ownerDid: actingAs ?? 'did:imajin:human', provider: 'github', slot: 'agent-two',
    sealedKeyField: `github-pat:${actingAs ?? 'did:imajin:human'}:agent-two`,
  });
  expect(await response.json()).toEqual({ label: 'agent-two', audienceDid: 'did:imajin:github-pat:agent-two' });
});
it.each([
  { error: 'denied', status: 401 },
  { identity: { id: 'did:imajin:agent', subtype: 'agent' } },
  { identity: { id: 'did:imajin:human', subtype: 'human', actingFor: 'did:imajin:org' } },
])('refuses an unauthenticated or delegated custody caller %#', async result => {
  auth.mockResolvedValue(result);
  expect((await POST(request({ label: 'writer', token: randomBytes(32).toString('hex') }))).status).toBeGreaterThanOrEqual(400);
  expect(seal).not.toHaveBeenCalled();
});
it.each([
  {}, { label: 'writer', token: '' }, { label: 1, token: 'synthetic' },
  { label: '../other', token: 'synthetic' }, { label: '', token: 'synthetic' },
  { label: 'writer', token: 'x'.repeat(4097) },
  { label: 'UPPER', token: 'synthetic' }, { label: 'a'.repeat(65), token: 'synthetic' },
  { label: 'writer', token: 1 }, { label: 'writer', token: null },
])('refuses invalid custody input %#', async body => {
  expect((await POST(request(body))).status).toBe(400);
  expect(seal).not.toHaveBeenCalled();
});
it('never logs or returns a token-bearing vault exception', async () => {
  const token = randomBytes(32).toString('hex');
  const logger = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  seal.mockRejectedValue(new Error(token));
  const response = await POST(request({ label: 'writer', token }));
  expect(await response.text()).not.toContain(token);
  expect(logger).not.toHaveBeenCalled();
  logger.mockRestore();
});

it.each(['active', 'removed'])('reuses a live slot or explicitly replaces a tombstoned name (%s)', async status => {
  read.mockResolvedValue({ status });
  expect((await POST(request({ label: 'writer', token: randomBytes(32).toString('hex') }))).status).toBe(201);
  expect(create).toHaveBeenCalledTimes(status === 'removed' ? 1 : 0);
});

it('fails before custody if a slot cannot be registered', async () => {
  create.mockRejectedValue(new Error('unavailable'));
  expect((await POST(request({ label: 'writer', token: randomBytes(32).toString('hex') }))).status).toBe(400);
  expect(seal).not.toHaveBeenCalled();
});

it.each([undefined, 'did:imajin:org'])('lists only live sealed PAT identifiers for the acting owner %s', async actingAs => {
  const ownerDid = actingAs ?? 'did:imajin:human';
  auth.mockResolvedValue({ identity: { id: 'did:imajin:human', subtype: 'human', actingAs } });
  const row = (slot: string, extra = {}) => ({
    ownerDid, provider: 'github', purpose: 'inference', status: 'active', slot, ...extra,
  });
  list.mockResolvedValue([
    row('writer'), row('pending'), row('absent'), row('corrupt'),
    row('removed', { status: 'removed' }), row('revoked', { revokedAt: new Date() }),
    row('suspended', { orgSuspendedAt: new Date() }), row('expired', { expiresAt: new Date(0) }),
    row('other', { ownerDid: 'did:imajin:other' }), row('billing', { purpose: 'billing' }),
    row('warp', { provider: 'warp' }),
  ]);
  status.mockImplementation(async (field: string) => {
    if (field.endsWith(':writer')) return 'ready';
    if (field.endsWith(':pending')) return 'pending-grant';
    return field.endsWith(':corrupt') ? 'unverifiable' : 'absent';
  });
  const response = await GET(request({}));
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ pats: [
    { label: 'writer', audienceDid: 'did:imajin:github-pat:writer' },
    { label: 'pending', audienceDid: 'did:imajin:github-pat:pending' },
  ] });
  expect(list).toHaveBeenCalledWith(ownerDid);
  expect(status).toHaveBeenCalledTimes(4);
  expect(seal).not.toHaveBeenCalled();
});

it.each([
  [{ error: 'denied', status: 401 }, 401],
  [{ error: 'denied', status: 403 }, 403],
  [{ identity: { subtype: 'agent' } }, 403],
  [{ identity: { subtype: 'presence' } }, 403],
  [{ identity: { subtype: 'human', actingFor: 'did:imajin:org' } }, 403],
] as const)('denies both custody methods before reading storage %#', async (result, expected) => {
  auth.mockResolvedValue(result);
  expect((await GET(request({}))).status).toBe(expected);
  expect((await POST(request({}))).status).toBe(expected);
  expect(list).not.toHaveBeenCalled();
  expect(status).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('returns an empty list and a generic error on failed metadata reads', async () => {
  list.mockResolvedValue([]);
  expect(await (await GET(request({}))).json()).toEqual({ pats: [] });
  list.mockRejectedValue(new Error('internal details'));
  const response = await GET(request({}));
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain('internal details');
});

it('accepts label and token length boundaries and rejects malformed JSON', async () => {
  const label = 'a'.repeat(64);
  const token = randomBytes(2048).toString('hex');
  expect((await POST(request({ label, token }))).status).toBe(201);
  expect((await POST(new Request('https://kernel.test/github/api/pats', { method: 'POST', body: '{' }))).status).toBe(400);
});
