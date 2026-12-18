import { requireAuth, resolveActingDid } from '@imajin/auth';
import type { NextRequest } from 'next/server';
import type { ConnectorOwnerResult } from './connector-owner-did';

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
  return { ok: true, ownerDid: resolveActingDid(identity) };
}
