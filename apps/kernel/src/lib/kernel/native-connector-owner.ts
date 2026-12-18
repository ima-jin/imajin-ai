import { requireAuth, resolveActingDid } from '@imajin/auth';
import type { NextRequest } from 'next/server';
import type { ConnectorOwnerResult } from './connector-owner-did';
import { db } from '@/src/db';
import { authorizeOrgConnectionAdmin } from './org-held-connection-policy';
import { ExternalMcpError } from './external-mcp-policy';

/** Native management is not agent OAuth consent or runtime invocation authority. */
export async function resolveNativeConnectorOwner(request: NextRequest): Promise<ConnectorOwnerResult> {
  const auth = await requireAuth(request, { sessionOnly: true, service: 'connections' });
  if ('error' in auth) return { ok: false, error: auth.error, status: auth.status };
  const identity = auth.identity;
  if (identity.scope !== 'actor' || identity.subtype !== 'human' || identity.actingFor
    || request.headers.has('authorization') || request.headers.has('x-app-did')
    || request.headers.has('x-app-authorization') || request.headers.has('x-acting-for')
    || (identity.actingAs && !['owner', 'admin'].includes(identity.actingAsRole ?? ''))) {
    return { ok: false, error: 'A direct human owner or organization admin session is required', status: 403 };
  }
  const ownerDid = resolveActingDid(identity);
  if (identity.actingAs) {
    try {
      await db.transaction(tx => authorizeOrgConnectionAdmin(tx, { actorDid: identity.id, orgDid: ownerDid }));
    } catch (error) {
      return {
        ok: false,
        error: error instanceof ExternalMcpError ? error.message : 'Organization management context unavailable',
        status: error instanceof ExternalMcpError ? error.status : 503,
      };
    }
  }
  return { ok: true, ownerDid };
}
