import { NextRequest, NextResponse } from 'next/server';
import { db, identities, challenges } from '@/src/db';
import { eq } from 'drizzle-orm';
import { generateChallenge } from '@/src/lib/auth/crypto';
import { randomUUID } from 'node:crypto';
import { rateLimit, getClientIP } from '@imajin/config';
import { hasDfosChain } from '@/src/lib/auth/dfos';
import { withLogger } from '@imajin/logger';

/**
 * POST /api/login/challenge
 * Request a challenge to sign for login
 * 
 * Body: {
 *   handle?: string,
 *   did?: string
 * }
 * 
 * Returns: {
 *   challengeId: string,
 *   challenge: string (hex),
 *   expiresAt: string (ISO)
 * }
 */
export const POST = withLogger('kernel', async (request: NextRequest, { log }) => {
  const ip = getClientIP(request);
  const rl = rateLimit(`auth-api-login-challenge:${ip}`, 10, 60_000);
  if (rl.limited) {
    return NextResponse.json(
      { error: 'Too many requests', retryAfter: rl.retryAfter },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfter) } }
    );
  }

  try {
    const body = await request.json();
    const { handle, did, publicKey } = body;

    if (!handle && !did && !publicKey) {
      return NextResponse.json(
        { error: 'handle or did required' },
        { status: 400 }
      );
    }

    // Find identity
    let identity;
    if (publicKey) {
      if (typeof publicKey !== 'string' || !/^[a-f0-9]{64}$/i.test(publicKey)) {
        return NextResponse.json({ error: 'Invalid public key' }, { status: 400 });
      }
      const results = await db.select().from(identities).where(eq(identities.publicKey, publicKey)).limit(1);
      identity = results[0];
    } else if (did) {
      const results = await db
        .select()
        .from(identities)
        .where(eq(identities.id, did))
        .limit(1);
      identity = results[0];
    } else if (handle) {
      const results = await db
        .select()
        .from(identities)
        .where(eq(identities.handle, handle.toLowerCase()))
        .limit(1);
      identity = results[0];
    }

    if (!identity) {
      return NextResponse.json(
        { error: 'Identity not found' },
        { status: 404 }
      );
    }

    // Generate challenge
    const challengeId = `chl_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const challenge = generateChallenge();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

    // Store challenge
    await db.insert(challenges).values({
      id: challengeId,
      identityId: identity.id,
      challenge,
      expiresAt,
    });

    // Tell the client whether they need to create + submit a DFOS genesis chain.
    // If false, the client should include dfosChain in the /login/verify request.
    const hasChain = await hasDfosChain(identity.id);

    return NextResponse.json({
      did: identity.id,
      challengeId,
      challenge,
      expiresAt: expiresAt.toISOString(),
      hasDfosChain: hasChain,
    });

  } catch (error) {
    log.error({ err: String(error) }, 'Challenge error');
    return NextResponse.json(
      { error: 'Failed to create challenge' },
      { status: 500 }
    );
  }
});
