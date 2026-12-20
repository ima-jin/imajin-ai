import {
  findConnectorManifestAsset, readActiveConnectorScopes, publishConnectorScopeManifest,
} from '@/src/lib/kernel/scope-manifest-core';
import { connectorScopeDescriptors, requiresConsentRow } from '@/src/lib/kernel/scope-projections';
import { CONNECTOR_DID } from './store';

export const findManifest = (did: string) => findConnectorManifestAsset(did, CONNECTOR_DID, 'primary');
export const readScopes = (did: string) => readActiveConnectorScopes(did, 'tailscale', CONNECTOR_DID, 'primary');
export const publishScopes = (did: string, scopes: readonly string[]) => publishConnectorScopeManifest({
  ownerDid: did, connectorDid: CONNECTOR_DID, channel: 'tailscale', filename: 'tailscale-scope-manifest.md',
  scopeDescriptors: connectorScopeDescriptors('tailscale'), scopes,
  isOnConsent: scope => requiresConsentRow('tailscale', scope), slot: 'primary',
});
