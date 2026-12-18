import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ principal: vi.fn(), rows: vi.fn(), status: vi.fn() }));
vi.mock('@/src/lib/auth/grant-principal', () => ({ requireGrantPrincipal: h.principal }));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({ listConnectorRegistrations: h.rows }));
vi.mock('@/src/lib/vault/field-status', () => ({ vaultFieldStatus: h.status }));
import { GET } from '../route';
import { connectionVaultField } from '@/src/lib/kernel/connection-slots';

afterEach(() => vi.resetAllMocks());
const request = () => new Request('https://kernel.test/auth/api/grants/connections');
const row = (ownerDid: string, slot: string, extra = {}) => ({
  ownerDid, provider: 'github', slot, label: `Label ${slot}`, purpose: 'inference',
  status: 'active', revokedAt: null, orgSuspendedAt: null, expiresAt: null, ...extra,
});

describe('credential picker metadata', () => {
  it.each([false, true])('projects ready credential audiences only for the acting owner (org=%s)', org => {
    return (async () => {
      const owner = org ? 'did:imajin:org' : 'did:imajin:human';
      h.principal.mockResolvedValue({ identity: { id: 'did:imajin:human', ...(org ? { actingAs: owner } : {}) } });
      h.rows.mockResolvedValue([
        row(owner, 'app'), row(owner, 'oauth'), row(owner, 'pat'),
        row(owner, 'pending'), row(owner, 'revoked', { revokedAt: new Date() }),
        row(owner, 'removed', { status: 'removed' }), row(owner, 'expired', { expiresAt: new Date(0) }),
        row(owner, 'suspended', { orgSuspendedAt: new Date() }), row(owner, 'billing', { purpose: 'billing' }),
        row('did:imajin:foreign', 'foreign'), row(owner, 'warp', { provider: 'warp' }),
      ]);
      const ready = new Set([
        connectionVaultField('github-installation', owner, 'app'),
        connectionVaultField('github-oauth', owner, 'oauth'),
        connectionVaultField('github-pat', owner, 'pat'),
      ]);
      h.status.mockImplementation(async field => ready.has(field) ? 'ready' : 'pending-grant');
      const response = await GET(request());
      expect(response.headers.get('cache-control')).toBe('no-store');
      const data = await response.json();
      expect(h.rows).toHaveBeenCalledWith(owner);
      expect(data).toEqual({ ownerDid: owner, connections: [
        { provider: 'github', slot: 'app', label: 'Label app', credentialKind: 'GitHub App installation', audienceDid: 'did:imajin:github-installation:app' },
        { provider: 'github', slot: 'oauth', label: 'Label oauth', credentialKind: 'GitHub OAuth connection', audienceDid: 'did:imajin:github-connection:oauth' },
        { provider: 'github', slot: 'pat', label: 'Label pat', credentialKind: 'GitHub PAT', audienceDid: 'did:imajin:github-pat:pat' },
        { provider: 'github', slot: 'pending', label: 'Label pending' },
        { provider: 'warp', slot: 'warp', label: 'Label warp' },
      ] });
      expect(h.status).toHaveBeenCalledTimes(12);
      expect(JSON.stringify(data)).not.toContain('sealedKeyField');
    })();
  });

  it.each([401, 403])('does not list or inspect custody on a denied principal (%s)', async status => {
    h.principal.mockResolvedValue({ error: 'Denied', status });
    expect((await GET(request())).status).toBe(status);
    expect(h.rows).not.toHaveBeenCalled();
    expect(h.status).not.toHaveBeenCalled();
  });

  it('returns no options for no slots without guessing primary', async () => {
    h.principal.mockResolvedValue({ identity: { id: 'did:imajin:human' } });
    h.rows.mockResolvedValue([]);
    expect(await (await GET(request())).json()).toEqual({ ownerDid: 'did:imajin:human', connections: [] });
    expect(h.status).not.toHaveBeenCalled();
  });
});
