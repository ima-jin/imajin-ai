import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ auth: vi.fn(), member: vi.fn(), business: vi.fn() }));
vi.mock('@imajin/auth', () => ({
  requireAuth: h.auth, resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('../group-membership', () => ({ isActiveGroupMember: h.member }));
vi.mock('../instance-registry', () => ({
  requireBusiness: h.business, InstanceError: class extends Error { constructor(message: string, public status: number) { super(message); } },
}));
import { requireBusinessViewer } from '../business-instances';
import { InstanceError } from '../instance-registry';
const human = { id: 'did:imajin:human', subtype: 'human' };
const org = 'did:imajin:business';
const request = (query = '') => new Request(`http://kernel.test/auth/agents/instances${query}`);
beforeEach(() => {
  vi.resetAllMocks();
  h.auth.mockResolvedValue({ identity: { ...human, actingAs: org, actingAsRole: 'owner' } });
  h.member.mockResolvedValue(true);
});
describe('business instance viewer', () => {
  it('resolves acting business, retaining the human for live role checks', async () => {
    expect(await requireBusinessViewer(request())).toEqual({ ownerDid: org, canManage: true });
    expect(h.auth).toHaveBeenCalledWith(expect.any(Request), { service: 'auth', allowMemberActAs: true });
    expect(h.member).toHaveBeenLastCalledWith(org, human.id, undefined, {
      activeHuman: true, roles: ['owner', 'admin'], service: 'auth',
    });
  });
  it('admits a plain member read without lifecycle authority', async () => {
    h.member.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await requireBusinessViewer(request())).toEqual({ ownerDid: org, canManage: false });
  });
  it('allows a personal-context member to select their org for read only', async () => {
    h.auth.mockResolvedValue({ identity: human });
    expect(await requireBusinessViewer(request(`?orgDid=${org}`))).toEqual({ ownerDid: org, canManage: false });
  });
  it('does not fall back to personal context when acting-as is denied', async () => {
    h.auth.mockResolvedValue({ error: 'Denied act-as', status: 403 });
    expect(await requireBusinessViewer(request())).toEqual({ error: 'Denied act-as', status: 403 });
    expect(h.member).not.toHaveBeenCalled();
  });
  it.each([401, 403, 503])('preserves authentication failure %s', async status => {
    h.auth.mockResolvedValue({ error: 'Denied', status });
    expect(await requireBusinessViewer(request())).toEqual({ error: 'Denied', status });
  });
  it('denies a non-member, removed member or suspended human before reading instances', async () => {
    h.member.mockResolvedValue(false);
    expect(await requireBusinessViewer(request())).toMatchObject({ status: 403 });
    expect(h.business).not.toHaveBeenCalled();
  });
  it.each([{ ...human, actingFor: org }, { ...human, subtype: 'agent' }])('denies delegated and agent identities', async identity => {
    h.auth.mockResolvedValue({ identity });
    expect(await requireBusinessViewer(request(`?orgDid=${org}`))).toMatchObject({ status: 403 });
  });
  it('rejects non-business scope', async () => {
    h.business.mockRejectedValue(new InstanceError('Business required', 403));
    expect(await requireBusinessViewer(request())).toMatchObject({ status: 403 });
  });
  it('does not mask storage errors as authorization', async () => {
    h.business.mockRejectedValue(new Error('storage'));
    await expect(requireBusinessViewer(request())).rejects.toThrow('storage');
  });
});
