/**
 * DELETE /auth/api/grants/:grantId/capabilities/:capability — revoke a
 * single capability (#1882 item 4), leaving every other capability on the
 * grant — and the grant itself — untouched.
 *
 * PUT /auth/api/grants/:grantId/capabilities/:capability — add a single
 * capability to an existing, active grant (#2108), the additive mirror of
 * the DELETE above. An optional { connectionPins } body sets or changes an
 * existing capability's provider pin in the same signed transaction.
 * Idempotent when neither the capability nor its pin changes.
 *
 * Both verbs are session-authenticated; only the delegator who issued the
 * grant may revoke or add capabilities on it.
 */
import { NextResponse } from 'next/server';
import { authErrorResponse } from '@imajin/auth';
import { requireGrantPrincipal } from '@/src/lib/auth/grant-principal';
import { revokeGrantCapability, addGrantCapability } from '@/src/lib/auth/grants';

export async function DELETE(
  request: Request,
  props: { params: Promise<{ grantId: string; capability: string }> },
) {
  const { grantId, capability } = await props.params;

  const authResult = await requireGrantPrincipal(request);
  if ('error' in authResult) {
    return authErrorResponse(authResult);
  }
  const requestedBy = authResult.identity.actingAs ?? authResult.identity.id;

  const result = await revokeGrantCapability({
    grantId,
    capability: decodeURIComponent(capability),
    requestedBy,
    actorDid: authResult.identity.id,
  });
  if ('error' in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json(result);
}

export async function PUT(
  request: Request,
  props: { params: Promise<{ grantId: string; capability: string }> },
) {
  const { grantId, capability } = await props.params;
  const authResult = await requireGrantPrincipal(request);
  if ('error' in authResult) {
    return authErrorResponse(authResult);
  }
  const requestedBy = authResult.identity.actingAs ?? authResult.identity.id;

  let body: { connectionPins?: unknown } = {};
  const text = await request.text();
  if (text) {
    try { body = JSON.parse(text); } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Body must be an object' }, { status: 400 });
    }
  }
  const result = await addGrantCapability({
    grantId,
    capability: decodeURIComponent(capability),
    requestedBy,
    actorDid: authResult.identity.id,
    ...(body.connectionPins === undefined ? {} : { connectionPins: body.connectionPins }),
  });
  if ('error' in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json(result);
}
