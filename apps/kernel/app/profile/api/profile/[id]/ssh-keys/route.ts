import { NextResponse } from 'next/server';
import { authErrorResponse, requireAuth, resolveActingDid } from '@imajin/auth';
import { db } from '@/src/db';
import { changeProfileSshKey, listProfileSshKeys, ProfileSshKeyError } from '@/src/lib/profile/ssh-keys';

type Context = { params: Promise<{ id: string }> };
const headers = { 'Cache-Control': 'private, no-store' };

async function route(request: Request, context: Context, action: 'list' | 'add' | 'remove') {
  const auth = await requireAuth(request, { service: 'profile' });
  if ('error' in auth) return authErrorResponse(auth);
  const identity = auth.identity;
  const did = resolveActingDid(identity);
  const { id } = await context.params;
  if (id !== did || identity.actingFor || identity.subtype !== 'human'
    || (identity.actingAs && identity.actingAsRole !== 'owner')) {
    return NextResponse.json({ error: 'Profile owner required' }, { status: 403, headers });
  }
  try {
    const profile = await db.query.profiles.findFirst({ where: (p, { eq }) => eq(p.did, did) });
    if (!profile) return NextResponse.json({ error: 'Profile not found' }, { status: 404, headers });
    if (action === 'list') return NextResponse.json({ keys: await listProfileSshKeys(did) }, { headers });
    const text = await request.text();
    if (text.length > 10_000) throw new ProfileSshKeyError('SSH key request too large', 400);
    let body: Record<string, unknown>;
    try { body = JSON.parse(text); }
    catch { throw new ProfileSshKeyError('Invalid JSON', 400); }
    const field = action === 'add' ? 'publicKey' : 'fingerprint';
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 1 || !(field in body)) throw new ProfileSshKeyError('Invalid SSH key fields', 400);
    return NextResponse.json(await changeProfileSshKey(did, identity.id, action, body[field]), { headers });
  } catch (error) {
    // Neither untrusted key input nor exception text may reach logs or attestations.
    return NextResponse.json({ error: error instanceof ProfileSshKeyError ? error.message : 'SSH key operation unavailable' },
      { status: error instanceof ProfileSshKeyError ? error.status : 503, headers });
  }
}

export const GET = (request: Request, context: Context) => route(request, context, 'list');
export const POST = (request: Request, context: Context) => route(request, context, 'add');
export const DELETE = (request: Request, context: Context) => route(request, context, 'remove');
