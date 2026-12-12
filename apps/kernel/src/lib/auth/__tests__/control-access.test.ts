import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppAuthContext } from '@imajin/auth';

const mocks = vi.hoisted(() => ({
  select: vi.fn(), introspect: vi.fn(), bindings: vi.fn(),
  tables: { registryApps: {}, identities: {}, agentProvisions: {}, attestations: {} },
}));
vi.mock('@/src/db', () => ({ db: { select: mocks.select }, ...mocks.tables }));
vi.mock('../grants', () => ({ introspectGrant: mocks.introspect }));
vi.mock('../instance-bindings', () => ({ instanceBindings: mocks.bindings }));
import { controlAccess } from '../control-access';

const auth: AppAuthContext = {
  appDid: 'did:imajin:box', userDid: 'did:imajin:owner', scopes: ['identity:read'], attestationId: 'att_consent',
};
let app: object[];
let agents: object[];
let provisions: object[];
let consent: object[];

beforeEach(() => {
  vi.clearAllMocks();
  app = [{ ownerDid: auth.userDid }];
  agents = [{}];
  provisions = [{ servingDid: auth.userDid, harness: 'openclaw', status: 'booted' }];
  consent = [{ revokedAt: null, expiresAt: null }];
  mocks.introspect.mockResolvedValue({ authorized: false });
  mocks.bindings.mockResolvedValue([]);
  mocks.select.mockImplementation(() => ({
    from: (table: object) => {
      const rows = table === mocks.tables.registryApps ? app : table === mocks.tables.identities ? agents
        : table === mocks.tables.agentProvisions ? provisions : consent;
      const result = Promise.resolve(rows);
      return { where: () => ({ then: result.then.bind(result), limit: () => result }) };
    },
  }));
});

describe('box control admission', () => {
  it('uses a started OpenClaw instance binding for org ownership, without personal fallback', async () => {
    provisions = [];
    app = [{ ownerDid: 'did:imajin:org' }];
    mocks.bindings.mockResolvedValue([{ ownerDid: 'did:imajin:org', harness: 'openclaw', state: 'started' }]);
    expect(await controlAccess({ ...auth, actingAs: 'did:imajin:org' })).toBe('did:imajin:org');
    expect(mocks.bindings).toHaveBeenCalledWith({ agentDid: auth.appDid });
    expect(await controlAccess(auth)).toBeNull();
    expect(await controlAccess({ ...auth, actingAs: 'did:imajin:other' })).toBeNull();
    mocks.introspect.mockResolvedValueOnce({ authorized: true });
    expect(await controlAccess(auth)).toBe(auth.userDid);
    expect(mocks.introspect).toHaveBeenLastCalledWith({
      agentDid: auth.userDid, delegatorDid: 'did:imajin:org', capability: 'runtime:operate', targetDid: auth.appDid,
    });
  });
  it.each([
    [], [{ ownerDid: auth.userDid, harness: 'nanoclaw', state: 'started' }],
    ...['created', 'stopped', 'destroyed'].map(state => [{ ownerDid: auth.userDid, harness: 'openclaw', state }]),
    [{ ownerDid: 'did:imajin:other', harness: 'openclaw', state: 'started' }],
    [{ ownerDid: auth.userDid }, { ownerDid: auth.userDid }],
  ])('refuses absent, ambiguous, inactive or mismatched instance bindings %j', async (...rows) => {
    provisions = [];
    mocks.bindings.mockResolvedValue(rows);
    expect(await controlAccess(auth)).toBeNull();
  });
  it('never bypasses a retired legacy provision through an instance binding', async () => {
    provisions = [{ servingDid: auth.userDid, harness: 'openclaw', status: 'revoked' }];
    mocks.bindings.mockResolvedValue([{ ownerDid: auth.userDid, harness: 'openclaw', state: 'started' }]);
    expect(await controlAccess(auth)).toBeNull();
    expect(mocks.bindings).not.toHaveBeenCalled();
  });
  it('fails closed on unavailable instance history or withdrawn consent', async () => {
    provisions = [];
    mocks.bindings.mockRejectedValueOnce(new Error('invalid instance signature'));
    await expect(controlAccess(auth)).rejects.toThrow('invalid instance signature');
    mocks.bindings.mockResolvedValue([{ ownerDid: auth.userDid, harness: 'openclaw', state: 'started' }]);
    consent = [];
    expect(await controlAccess(auth)).toBeNull();
  });
  it('allows the personal owner without an operator grant', async () => {
    expect(await controlAccess(auth)).toBe(auth.userDid);
    expect(mocks.introspect).not.toHaveBeenCalled();
  });
  it('uses verified actingAs for an org-owned box, never the raw session DID', async () => {
    app = [{ ownerDid: 'did:imajin:org' }];
    provisions = [{ servingDid: 'did:imajin:org', harness: 'openclaw', status: 'envelope_rendered' }];
    expect(await controlAccess({ ...auth, actingAs: 'did:imajin:org' })).toBe('did:imajin:org');
    expect(await controlAccess(auth)).toBeNull();
    app = [{ ownerDid: auth.userDid, revokedAt: new Date() }];
    expect(await controlAccess(auth)).toBeNull();
  });
  it('does not fall back to personal ownership while acting as another org', async () => {
    expect(await controlAccess({ ...auth, actingAs: 'did:imajin:other' })).toBeNull();
  });
  it('requires a grant from this owner for runtime:operate on this exact agent', async () => {
    const guest = { ...auth, userDid: 'did:imajin:operator' };
    expect(await controlAccess(guest)).toBeNull();
    expect(mocks.introspect).toHaveBeenCalledWith({
      agentDid: guest.userDid, delegatorDid: auth.userDid, capability: 'runtime:operate', targetDid: auth.appDid,
    });
    mocks.introspect.mockResolvedValueOnce({ authorized: true });
    expect(await controlAccess(guest)).toBe(guest.userDid);
    // Grant/capability revocation or expiry is read again on the next call.
    expect(await controlAccess(guest)).toBeNull();
  });
  it.each([{ isServiceToken: true }, { userDid: '' }, { actingFor: 'did:imajin:owner' }])('rejects non-human credential context %j', async patch => {
    expect(await controlAccess({ ...auth, ...patch })).toBeNull();
    expect(mocks.select).not.toHaveBeenCalled();
  });
  it('refuses missing/inactive app and suspended/missing agent', async () => {
    app = [];
    expect(await controlAccess(auth)).toBeNull();
    app = [{ ownerDid: auth.userDid }];
    agents = [];
    expect(await controlAccess(auth)).toBeNull();
  });
  it.each([
    [], [{ servingDid: auth.userDid }, { servingDid: auth.userDid }],
    [{ servingDid: auth.userDid, harness: 'nanoclaw', status: 'booted' }],
    [{ servingDid: auth.userDid, harness: 'openclaw', status: 'revoked' }],
    [{ servingDid: auth.userDid, harness: 'openclaw', status: 'booted', revokedAt: new Date() }],
    [{ servingDid: 'did:imajin:other', harness: 'openclaw', status: 'booted' }],
  ])('refuses an absent, ambiguous, retired or mismatched provision %j', async (...rows) => {
    provisions = rows;
    expect(await controlAccess(auth)).toBeNull();
  });
  it.each([[], [{ revokedAt: new Date() }], [{ expiresAt: new Date(0) }]])('rechecks app consent live %j', async (...rows) => {
    consent = rows;
    expect(await controlAccess(auth)).toBeNull();
  });
  it('never turns storage failure into admission', async () => {
    mocks.select.mockImplementationOnce(() => { throw new Error('offline'); });
    await expect(controlAccess(auth)).rejects.toThrow('offline');
  });
});
