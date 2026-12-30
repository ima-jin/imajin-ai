import { NextRequest, NextResponse } from 'next/server';
import { db, identities, challenges, tokens } from '@/src/db';
import { eq, and, isNull, gt } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { TOKEN_TTL, crypto } from '@imajin/auth';
import { createLogger } from '@imajin/logger';
import { boxIdentityActive } from '@/src/lib/auth/box-recipient-auth';

const log = createLogger('kernel');

/**
 * POST /api/authenticate
 * Submit signed challenge, receive token
 * 
 * Request:
 * {
 *   id: "did:imajin:xxx",
 *   challengeId: "uuid",
 *   signature: "hex-string" (signature of the challenge string)
 * }
 * 
 * Response:
 * {
 *   token: "imajin_tok_xxx",
 *   expiresAt: "ISO-8601",
 *   identity: { id, type, name }
 * }
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { id, challengeId, signature } = body;

    if (!id || !challengeId || !signature) {
      return NextResponse.json(
        { error: 'id, challengeId, and signature required' },
        { status: 400 }
      );
    }

    // Get identity
    const [identity] = await db
      .select()
      .from(identities)
      .where(eq(identities.id, id))
      .limit(1);

    if (!identity) {
      return NextResponse.json(
        { error: 'Identity not found' },
        { status: 404 }
      );
    }

    if (!await boxIdentityActive(identity)) {
      return NextResponse.json({ error: 'Box recipient unavailable' }, { status: 403 });
    }

    // Get and validate challenge
    const [challenge] = await db
      .select()
      .from(challenges)
      .where(
        and(
          eq(challenges.id, challengeId),
          eq(challenges.identityId, id),
          isNull(challenges.usedAt),
          gt(challenges.expiresAt, new Date())
        )
      )
      .limit(1);

    if (!challenge) {
      return NextResponse.json(
        { error: 'Invalid or expired challenge' },
        { status: 400 }
      );
    }

    // Reuse the shared verifier over the exact challenge, not a SignedMessage.
    const isValid = crypto.verifySync(
      signature,
      challenge.challenge,
      identity.publicKey
    );

    if (!isValid) {
      return NextResponse.json(
        { error: 'Invalid signature' },
        { status: 401 }
      );
    }

    // A challenge is one-use even when two valid proofs arrive concurrently.
    const consumed = await db
      .update(challenges)
      .set({ usedAt: new Date() })
      .where(and(eq(challenges.id, challengeId), isNull(challenges.usedAt), gt(challenges.expiresAt, new Date())))
      .returning({ id: challenges.id });
    if (!consumed.length) {
      return NextResponse.json({ error: 'Invalid or expired challenge' }, { status: 400 });
    }

    // Generate token
    const tokenId = `imajin_tok_${randomBytes(24).toString('hex')}`;
    const expiresAt = new Date(Date.now() + TOKEN_TTL);

    await db.insert(tokens).values({
      id: tokenId,
      identityId: id,
      expiresAt,
    });

    return NextResponse.json({
      token: tokenId,
      expiresAt: expiresAt.toISOString(),
      identity: {
        id: identity.id,
        scope: identity.scope,
        subtype: identity.subtype,
        name: identity.name,
      },
    });

  } catch (error) {
    log.error({ err: String(error) }, 'Authenticate error');
    return NextResponse.json(
      { error: 'Failed to authenticate' },
      { status: 500 }
    );
  }
}
