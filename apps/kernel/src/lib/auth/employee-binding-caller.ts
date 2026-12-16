import { NextResponse } from 'next/server';
import { requireAuth, authErrorResponse } from '@imajin/auth';
import { and, eq, isNull } from 'drizzle-orm';
import { db, identities } from '@/src/db';

/** Consent belongs to the authenticated human, never an acting org or an agent delegator. */
export async function employeeBindingCaller(request: Request) {
  const auth = await requireAuth(request, { service: 'auth', allowMemberActAs: true });
  if ('error' in auth) return { errorResponse: authErrorResponse(auth) };
  const { identity } = auth;
  const [human] = await db.select({ id: identities.id }).from(identities).where(and(
    eq(identities.id, identity.id), eq(identities.scope, 'actor'), eq(identities.subtype, 'human'),
    isNull(identities.suspendedAt),
  )).limit(1);
  if (!human || identity.actingFor) {
    return { errorResponse: NextResponse.json({ error: 'Direct human authentication required' }, { status: 403 }) };
  }
  return { actor: { id: identity.id, effectiveDid: identity.actingAs ?? identity.id } };
}
