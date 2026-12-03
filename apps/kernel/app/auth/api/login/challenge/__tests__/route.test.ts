import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { randomBytes } from 'node:crypto';

const mock = vi.hoisted(() => ({
  select: vi.fn(), insert: vi.fn(), where: vi.fn(), values: vi.fn(),
}));
vi.mock('@/src/db', () => ({
  db: { select: mock.select, insert: mock.insert },
  identities: { id: 'id', publicKey: 'publicKey', handle: 'handle' }, challenges: {},
}));
vi.mock('drizzle-orm', () => ({ eq: (field: string, value: unknown) => ({ field, value }) }));
vi.mock('@/src/lib/auth/dfos', () => ({ hasDfosChain: vi.fn().mockResolvedValue(false) }));
vi.mock('@imajin/config', async original => ({
  ...await original<typeof import('@imajin/config')>(),
  rateLimit: () => ({ limited: false }), getClientIP: () => 'local',
}));
import { POST } from '../route';
const request = (body: unknown) => new NextRequest('http://localhost/auth/api/login/challenge', {
  method: 'POST', body: JSON.stringify(body),
});
beforeEach(() => {
  vi.clearAllMocks();
  mock.select.mockReturnValue({ from: () => ({ where: mock.where }) });
  mock.where.mockReturnValue({ limit: async () => [] });
  mock.insert.mockReturnValue({ values: mock.values });
});
describe('stored identity key lookup', () => {
  it('challenges the original stub DID, not a new DID derived from the claimed key', async () => {
    const publicKey = randomBytes(32).toString('hex');
    mock.where.mockReturnValue({ limit: async () => [{ id: 'did:imajin:claimed-stub', publicKey }] });
    const response = await POST(request({ publicKey }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ did: 'did:imajin:claimed-stub' });
    expect(mock.where).toHaveBeenCalledWith({ field: 'publicKey', value: publicKey });
    expect(mock.values).toHaveBeenCalledWith(expect.objectContaining({ identityId: 'did:imajin:claimed-stub' }));
  });
  it.each(['invalid', 42, {}])('rejects malformed public keys (%j) before database writes', async publicKey => {
    expect((await POST(request({ publicKey }))).status).toBe(400);
    expect(mock.insert).not.toHaveBeenCalled();
  });
  it('does not mint an identity for an unknown key', async () => {
    expect((await POST(request({ publicKey: randomBytes(32).toString('hex') }))).status).toBe(404);
    expect(mock.insert).not.toHaveBeenCalled();
  });
});
