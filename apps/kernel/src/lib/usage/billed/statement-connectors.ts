import { CONNECTOR_DIDS, CONNECTOR_CHANNELS } from '@imajin/auth/scope-vocabulary';
import { createConnectorTokenPaste } from '@/src/lib/kernel/connector-token-paste';

/** Billing credentials are separate from Warp agent keys and Moonshot inference keys. */
function statementConnector(provider: 'warp' | 'moonshot', displayName: string) {
  const scope = `${provider}:billing`;
  const connector = createConnectorTokenPaste({
    id: `${provider}-billing`,
    provider,
    purpose: 'billing',
    displayName,
    connectorDid: CONNECTOR_DIDS[provider],
    channel: CONNECTOR_CHANNELS[provider],
    preserveScopesOnRevoke: true,
  });
  return {
    ...connector,
    listOwners: () => connector.listActiveGrantOwners(scope),
    loadAdminApiKey: async (ownerDid: string) => (await connector.loadCredentials(ownerDid, scope))?.apiKey,
  };
}

// Warp requires a personal enterprise-admin key, NOT the dispatch Agent key.
export const warpBilling = statementConnector('warp', 'Warp Billing');
// Kimi requires a Moonshot Admin key with billing:read, NOT an inference key.
export const kimiBilling = statementConnector('moonshot', 'Kimi Billing');
