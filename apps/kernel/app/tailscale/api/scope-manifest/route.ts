import { createConnectorScopeManifestRoute } from '@/src/lib/kernel/scope-manifest-route';
import { resolveNativeConnectorOwner } from '@/src/lib/kernel/native-connector-owner';
import { findManifest, readScopes, publishScopes } from '@/src/lib/tailscale/scope-manifest';
import { connectionStatus } from '@/src/lib/tailscale/service';
import { validScopesForConnector } from '@/src/lib/kernel/scope-projections';

export const { GET, POST, OPTIONS } = createConnectorScopeManifestRoute({
  name: 'Tailscale', provider: 'tailscale',
  resolveOwner: async request => {
    const result = await resolveNativeConnectorOwner(request);
    if (!result.ok || !request.nextUrl.searchParams.has('slot')) return result;
    return { ok: false, status: 400, error: 'Tailscale inventory is principal-scoped; slots are not supported' };
  },
  validScopes: validScopesForConnector('tailscale'), findManifestAsset: findManifest, readActiveScopes: readScopes,
  publish: publishScopes, getExtraFields: connectionStatus,
});
