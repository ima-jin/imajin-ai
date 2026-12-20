import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { inventoryLegacyLinkReaders, legacyLinkReaders } from '../check-connector-grant-readers.mjs';

describe('legacy channel_links readers (#3653)', () => {
  it('permits only the audited remaining readers, never a new reader or a return of the three gates', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    expect(inventoryLegacyLinkReaders(root)).toEqual({
      'apps/kernel/app/auth/api/channel-link/[id]/route.ts': ['DELETE'],
      'apps/kernel/app/auth/api/channel-link/resolve/route.ts': ['GET'],
      'apps/kernel/app/auth/api/channel-link/route.ts': ['GET'],
      'apps/kernel/app/calendar/api/availability/matches/route.ts': ['GET', 'PATCH'],
      'apps/kernel/src/lib/auth/app-authorization-grant.ts': ['hasAppAuthorizationGrant'],
      'apps/kernel/src/lib/auth/channel-speaker.ts': ['resolveChannelSpeaker'],
      'apps/kernel/src/lib/discord/connector.ts': ['resolveActiveGrant'],
      'apps/kernel/src/lib/github/corpus-credential.ts': ['listCorpusGitHubConnectors'],
      'apps/kernel/src/lib/google/connector.ts': ['listActiveGrantConnections'],
      'apps/kernel/src/lib/kernel/app-pod-membership.ts': ['ownerGrant'],
      'apps/kernel/src/lib/kernel/connector-status.ts': ['readConnectorConnectionStatus'],
      'apps/kernel/src/lib/kernel/connector-token-paste.ts': ['listActiveGrantOwners'],
      'apps/kernel/src/lib/kernel/consent-scope-projection.ts': ['activeConnectorWideScopes', 'everRevokedConnectorWide'],
      'apps/kernel/src/lib/kernel/member-connection-gate.ts': ['authorizeCaller'],
      'apps/kernel/src/lib/kernel/scope-manifest-core.ts': [
        'listExternalScopeGrantees', 'publishConnectorScopeManifest', 'readActiveConnectorScopes',
      ],
      'apps/kernel/src/lib/local/connector.ts': ['resolveActiveGrant'],
      'apps/kernel/src/lib/mcp/mcp-grant.ts': ['resolveActiveMcpGrant'],
      'apps/kernel/src/lib/media/channel-links-surface.ts': ['apply', 'remove', 'syncRegistryScopes'],
      'apps/kernel/src/lib/profile/app-contact-auth.ts': ['relatedContactDids'],
      'apps/kernel/src/lib/quickbooks/connector.ts': ['listActiveGrantConnections', 'listActiveGrantOwners'],
    });
  });

  it.each([
    "import { channelLinks } from '@/src/db'; async function newGate() { return db.select().from(channelLinks); }",
    "import { channelLinks as links } from '@/src/db'; async function newGate() { return db.select().from(links); }",
    "const newGate = () => db.select().from(tables.channelLinks);",
    "const newGate = () => db.select().from(other).innerJoin(channelLinks, clause);",
    "async function newGate() { return sql`SELECT scopes FROM auth.channel_links`; }",
    'async function newGate() { return sql`SELECT scopes FROM "auth"."channel_links"`; }',
    'async function newGate() { return sql`SELECT scopes FROM auth.channel_links WHERE did = ${owner}`; }',
  ])('detects a new grant reader: %s', source => {
    expect(legacyLinkReaders(source)).toEqual([source.includes('SELECT') ? 'newGate:sql' : 'newGate']);
  });

  it('does not confuse retained writes, comments or registry reads with legacy readers', () => {
    expect(legacyLinkReaders(`
      // db.select().from(channelLinks) used to gate this.
      async function retainHistory() {
        await db.update(channelLinks).set({ status: 'revoked' });
        await db.insert(channelLinks).values(row);
        return db.select().from(connectors);
      }
    `)).toEqual([]);
  });
});
