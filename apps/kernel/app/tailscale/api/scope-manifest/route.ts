import { createConnectorScopeManifestRoute } from '@/src/lib/kernel/scope-manifest-route';
import { resolveNativeConnectorOwner } from '@/src/lib/kernel/native-connector-owner';
import { findManifest, readScopes, publishScopes } from '@/src/lib/tailscale/scope-manifest';
import { connectionStatus } from '@/src/lib/tailscale/service';

export const { GET, POST, OPTIONS } = createConnectorScopeManifestRoute({
  name: 'Tailscale', provider: 'tailscale', resolveOwner: resolveNativeConnectorOwner,
  validScopes: ['tailscale:read'], findManifestAsset: findManifest, readActiveScopes: readScopes,
  publish: publishScopes, getExtraFields: connectionStatus,
});
