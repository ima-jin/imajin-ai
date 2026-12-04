import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ guard: vi.fn(), values: vi.fn(), find: vi.fn(), insert: vi.fn(), log: vi.fn() }));
vi.mock('@/src/lib/public-form-guard', () => ({ guardPublicForm: mocks.guard }));
vi.mock('@imajin/config', async original => ({ ...await original<typeof import('@imajin/config')>(), settleFormResponse: async () => {} }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ error: mocks.log }) }));
vi.mock('@/src/lib/kernel/utils', () => ({
  jsonResponse: (body: unknown, status = 200) => Response.json(body, { status }),
  errorResponse: (error: string, status = 400) => Response.json({ error }, { status }),
}));
vi.mock('@/src/db', () => ({
  profiles: 'profiles', publicFormSubmissions: 'quarantine',
  db: { query: { profiles: { findFirst: mocks.find } }, insert: mocks.insert },
}));
import { POST } from '../route';
const valid = { publicKey: 'ab'.repeat(32), displayName: 'Example Person', bio: 'Example', formToken: 'rendered', website: '' };
const req = (body: unknown = valid) => new NextRequest('http://localhost/profile/api/register', { method: 'POST', body: JSON.stringify(body) });
beforeEach(() => {
  vi.clearAllMocks(); mocks.guard.mockResolvedValue('ok'); mocks.find.mockResolvedValue(null);
  mocks.insert.mockReturnValue({ values: mocks.values });
  mocks.values.mockReturnValue({ returning: async () => [{ did: 'did:imajin:fixture', handle: null, displayName: valid.displayName }] });
});
describe('anonymous profile intake guard', () => {
  it('preserves the live response shape behind a 200 confirmation', async () => {
    const response = await POST(req());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ did: 'did:imajin:fixture', handle: null, displayName: valid.displayName });
    expect(mocks.guard).toHaveBeenCalledWith('profile-register', valid);
    expect(mocks.insert).toHaveBeenCalledWith('profiles');
  });
  it('quarantines without creating a profile, seeding presence or leaking a spam flag', async () => {
    mocks.guard.mockResolvedValue('suspected_spam');
    const response = await POST(req());
    expect(response.status).toBe(200);
    expect(Object.keys(await response.json())).toEqual(['did', 'handle', 'displayName']);
    expect(mocks.insert).toHaveBeenCalledWith('quarantine');
    expect(mocks.insert).not.toHaveBeenCalledWith('profiles');
    expect(mocks.values).toHaveBeenCalledWith(expect.objectContaining({ status: 'suspected_spam' }));
    expect(mocks.find).not.toHaveBeenCalled();
  });
  it.each([null, {}, { ...valid, publicKey: 'not-hex' }, { ...valid, displayName: '' },
    { ...valid, displayName: 'x'.repeat(201) }, { ...valid, bio: 1 }, { ...valid, bio: 'x'.repeat(1001) },
    { ...valid, avatar: 'x'.repeat(2049) }, { ...valid, handle: 'x'.repeat(64) }, { ...valid, handle: 'invalid handle' },
    { ...valid, handle: 'admin' }])('rejects malformed profile fields %j', async body => {
    expect((await POST(req(body))).status).toBe(400);
    expect(mocks.insert).not.toHaveBeenCalled();
  });
  it('rejects malformed and oversized body bytes without storage', async () => {
    for (const body of ['{', 'x'.repeat(17000)]) {
      expect((await POST(new NextRequest('http://localhost/profile/api/register', { method: 'POST', body }))).status).toBe(400);
    }
  });
  it('fails closed without returning private admission errors', async () => {
    mocks.guard.mockRejectedValue(new Error('private detail'));
    const response = await POST(req());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('private detail');
    expect(mocks.log).toHaveBeenCalledWith({}, 'Registration failed');
  });
});
