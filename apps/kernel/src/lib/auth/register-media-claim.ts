import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { requireAuth, resolveActingDid } from '@imajin/auth';
import { db, assets, identities, invites, credentials, profiles, attestations } from '@/src/db';
import { verifiedClaimEmail } from './claimable-stub';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import { createSessionToken, getSessionCookieOptions } from './jwt';
import { withSessionCookie } from './session-cookie';
import { mediaShareAvailable, mediaShareUrls } from '../media/share-invite';

type ClaimInput = {
  inviteCode?: string; publicKey: string; handle?: string; name?: string;
  scope: string; subtype: string | null;
};

/** Called only after the registration payload's key-possession signature passes. */
export async function registerMediaClaim(request: Request, input: ClaimInput): Promise<NextResponse | null> {
  if (!input.inviteCode) return null;
  const [original] = await db.select().from(invites).where(eq(invites.code, input.inviteCode)).limit(1);
  if (original?.reasonContextType !== 'media_asset') return null;
  const auth = await requireAuth(request, { sessionOnly: true, service: 'auth' });
  if ('error' in auth) return NextResponse.json({ error: 'Verify your invitation email before signing up' }, { status: auth.status });
  // Binding a human's login key is self-only, never an organization act-as operation.
  if (resolveActingDid(auth.identity) !== original.toDid || auth.identity.actingFor || auth.identity.actingAs) {
    return NextResponse.json({ error: 'This invite is not for you' }, { status: 403 });
  }
  if (input.scope !== 'actor' || input.subtype !== 'human' || !input.handle
    || typeof input.name !== 'string' || !input.name.trim() || !/^[a-f0-9]{64}$/i.test(input.publicKey)) {
    return NextResponse.json({ error: 'A human keypair, handle and display name are required' }, { status: 400 });
  }

  const result = await persistClaim(original, input);
  if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
  const token = await createSessionToken({
    sub: result.did, handle: input.handle, name: result.name, scope: 'actor', subtype: 'human', tier: 'preliminary',
  });
  return withSessionCookie(NextResponse.json({
    did: result.did, handle: input.handle, created: false, claimed: true, redirectUrl: result.redirectUrl,
  }, { status: 201 }), token, getSessionCookieOptions());
}

async function persistClaim(original: typeof invites.$inferSelect, input: ClaimInput) {
  return db.transaction(async tx => {
    // Match media grant/revoke lock ordering. Recheck the invitation after auth.
    await tx.select({ id: assets.id }).from(assets).where(eq(assets.id, original.reasonContextId!)).for('update');
    const [invite] = await tx.select().from(invites).where(eq(invites.id, original.id)).for('update');
    if (!invite || !await mediaShareAvailable(invite, tx)) {
      return { error: 'This asset is no longer shared', status: 410 } as const;
    }
    const [identity] = await tx.select().from(identities).where(eq(identities.id, invite.toDid!)).for('update');
    const email = await verifiedClaimEmail(invite.toDid!, tx);
    if (!email || !identity?.publicKey.startsWith('stub_')) {
      return { error: 'Verify your email or sign in to your existing account', status: 401 } as const;
    }
    const [credential] = await tx.select().from(credentials)
      .where(and(eq(credentials.type, 'email'), eq(credentials.value, email))).limit(1);
    if (credential && credential.did !== identity.id) {
      return { error: 'Sign in to the account that owns this email', status: 403 } as const;
    }
    const [conflict] = await tx.select().from(identities).where(eq(identities.handle, input.handle!)).limit(1);
    if (conflict) return { error: 'Handle already taken', status: 409 } as const;
    const [keyOwner] = await tx.select().from(identities).where(eq(identities.publicKey, input.publicKey)).limit(1);
    if (keyOwner) return { error: 'Key already registered; sign in instead', status: 409 } as const;

    const name = input.name!.trim().slice(0, 100);
    const proof = await prepareMechanicalAttestation({
      subjectDid: identity.id, type: 'key.rotated', contextId: identity.id, contextType: 'identity',
      payload: { purpose: 'stub.claim', inviteId: invite.id, previousPublicKey: identity.publicKey, publicKey: input.publicKey },
    });
    await tx.update(identities).set({
      publicKey: input.publicKey, handle: input.handle, name, tier: 'preliminary',
      metadata: { ...(identity.metadata as Record<string, unknown>), stub: false }, updatedAt: new Date(),
    }).where(eq(identities.id, identity.id));
    await tx.insert(credentials).values([
      { id: `cred_${nanoid(16)}`, did: identity.id, type: 'keypair', value: input.publicKey, verifiedAt: new Date() },
      { id: `cred_${nanoid(16)}`, did: identity.id, type: 'email', value: email, verifiedAt: new Date() },
    ]).onConflictDoNothing();
    await tx.insert(profiles).values({
      did: identity.id, handle: input.handle, displayName: name, contactEmail: email,
    }).onConflictDoUpdate({ target: profiles.did, set: { handle: input.handle, displayName: name, contactEmail: email } });
    await tx.insert(attestations).values(proof);
    return { did: identity.id, name, redirectUrl: mediaShareUrls(invite).inviteUrl };
  });
}
