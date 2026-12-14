import { requireAuth, resolveActingDid } from '@imajin/auth';
import type { NextRequest } from 'next/server';

/** Delegated inference permission never grants connector-configuration authority. */
export async function canEditConnectorModels(request: NextRequest, ownerDid: string): Promise<boolean> {
  const auth = await requireAuth(request, { sessionOnly: true, service: 'connections' });
  if ('error' in auth) return false;
  const identity = auth.identity;
  if (request.headers.has('authorization') || request.headers.has('x-app-did')
    || request.headers.has('x-app-authorization') || request.headers.has('x-acting-for')
    || identity.actingFor || ['agent', 'presence'].includes(identity.subtype ?? '')) return false;
  if (resolveActingDid(identity) !== ownerDid) return false;
  return !identity.actingAs || ['owner', 'admin'].includes(identity.actingAsRole ?? '');
}
