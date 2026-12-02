import { enforceRoutePolicy, type IdentitySource } from '@imajin/auth/delegation-policy';

/** One disclosure policy shared by direct grants and frontmatter grant mutations. */
export function grantDisclosureGate(identity: IdentitySource | null, assetId: string, headers?: HeadersInit): Response | null {
  return enforceRoutePolicy(identity, 'media.asset.grants', { resourceId: assetId, headers });
}
