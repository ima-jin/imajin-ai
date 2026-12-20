import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mock = vi.hoisted(() => ({
  find: vi.fn(), read: vi.fn(), publish: vi.fn(), route: vi.fn(() => ({ GET: vi.fn(), POST: vi.fn(), OPTIONS: vi.fn() })),
  status: vi.fn(), owner: vi.fn(),
}));
vi.mock('@/src/lib/kernel/scope-manifest-core', () => ({
  findConnectorManifestAsset: mock.find, readActiveConnectorScopes: mock.read, publishConnectorScopeManifest: mock.publish,
}));
vi.mock('../store', () => ({ CONNECTOR_DID: 'did:imajin:tailscale-connector' }));
vi.mock('../service', () => ({ connectionStatus: mock.status }));
vi.mock('@/src/lib/kernel/scope-manifest-route', () => ({ createConnectorScopeManifestRoute: mock.route }));
vi.mock('@/src/lib/kernel/native-connector-owner', () => ({ resolveNativeConnectorOwner: mock.owner }));
import { findManifest, readScopes, publishScopes } from '../scope-manifest';
import '../../../../app/tailscale/api/scope-manifest/route';

describe('shared signed scope rail', () => {
  it('uses exact principal, provider and primary slot for reads and signed publication', async () => {
    await findManifest('did:imajin:org');
    expect(mock.find).toHaveBeenCalledWith('did:imajin:org', 'did:imajin:tailscale-connector', 'primary');
    await readScopes('did:imajin:org');
    expect(mock.read).toHaveBeenCalledWith('did:imajin:org', 'tailscale', 'did:imajin:tailscale-connector', 'primary');
    await publishScopes('did:imajin:org', ['tailscale:read']);
    const options = mock.publish.mock.calls[0][0];
    expect(options).toMatchObject({
      ownerDid: 'did:imajin:org', channel: 'tailscale', scopes: ['tailscale:read'], slot: 'primary',
    });
    expect(options.isOnConsent('tailscale:read')).toBe(true);
    expect(options.isOnConsent('tailscale:write')).toBe(false);
    expect(Object.keys(options.scopeDescriptors)).toEqual(['tailscale:read']);
  });
  it('wires only the read scope and direct owner/org-admin management', async () => {
    expect(mock.route).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'tailscale', validScopes: ['tailscale:read'], resolveOwner: expect.any(Function),
      getExtraFields: mock.status,
    }));
    const options = mock.route.mock.calls[0][0];
    mock.owner.mockResolvedValueOnce({ ok: true, ownerDid: 'did:imajin:org' });
    expect(await options.resolveOwner(new NextRequest('https://kernel.test/tailscale/api/scope-manifest')))
      .toEqual({ ok: true, ownerDid: 'did:imajin:org' });
    mock.owner.mockResolvedValueOnce({ ok: true, ownerDid: 'did:imajin:org' });
    expect(await options.resolveOwner(new NextRequest('https://kernel.test/tailscale/api/scope-manifest?slot=other')))
      .toMatchObject({ ok: false, status: 400 });
    mock.owner.mockResolvedValueOnce({ ok: false, status: 403, error: 'Denied' });
    expect(await options.resolveOwner(new NextRequest('https://kernel.test/tailscale/api/scope-manifest')))
      .toMatchObject({ ok: false, status: 403 });
  });
});
