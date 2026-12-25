import { inDatabaseLane } from '@imajin/db/server';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, isNotNull, lt } from 'drizzle-orm';
import { publish } from '@imajin/bus';
import { createLogger } from '@imajin/logger';
import { db, vaultDelegationGrants } from '@/src/db';
import { eraseInactiveGrantKeyMaterial } from '@/src/lib/vault';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import { requireCronAuth } from '@/src/cron/auth';
import { sweepExpiredAppSecretStaging } from '@/src/lib/apps/secret-staging';

const log = createLogger('kernel');

/**
 * This route mutates the database and must never be evaluated at build time.
 *
 * Without this, Next statically prerenders it: the only request access below used to be
 * guarded by `if (cronSecret)`, so with `CRON_SECRET` unset the handler looked
 * static and Next runs the sweep during `next build` — issuing UPDATEs against
 * whatever database the build environment points at, and baking the resulting
 * response into a static file instead of running the sweep per invocation.
 */
export const dynamic = 'force-dynamic';

/**
 * GET /api/cron/vault-grant-expiry — sweep expired-but-still-active delegation grants.
 *
 * Scheduled job (schedule: "0 * * * *" — hourly). Registered in src/cron/schedule.ts.
 * Protected by Authorization: Bearer {CRON_SECRET}.
 *
 * Expiry is already fail-safe at read time (SQL filter in fetchActiveGrant inside
 * loadAndUnseal), but `active` rows accumulate in the DB as the expiry wall-clock
 * passes.  This sweep cleans them up so the DB reflects true revocation state.
 *
 * It also erases the wrapped key material of the grants it expires. Without that,
 * an expired grant still carries a usable field key for anyone with `nodeXPriv`
 * and database access, so expiry would bound nothing in practice — which is what
 * makes short-lived grants worth having at all. The owner's copy in
 * `vault_owner_envelopes` is what a renewal is later issued from.
 *
 * Bus event: mirrors vault.delegation.revoked from POST /api/vault/delegation/revoke.
 */
async function handleGet(request: NextRequest) {
  // Fail closed (#2550): 503 when CRON_SECRET is unset, 401 on a wrong bearer.
  const denied = await requireCronAuth(request);
  if (denied) return denied;

  try {
    const identity = getNodeSigningIdentity();
    const now = new Date();

    const swept = await db
      .update(vaultDelegationGrants)
      .set({ status: 'revoked', revokedAt: now })
      .where(
        and(
          eq(vaultDelegationGrants.status, 'active'),
          isNotNull(vaultDelegationGrants.expiresAt),
          lt(vaultDelegationGrants.expiresAt, now),
        ),
      )
      .returning();

    const erasedGrantIds = await eraseInactiveGrantKeyMaterial(swept);

    // Emit vault.delegation.revoked per row — mirrors POST /api/vault/delegation/revoke.
    for (const grant of swept) {
      publish('vault.delegation.revoked', {
        issuer: identity.senderDid,
        subject: grant.subject,
        scope: 'vault',
        payload: {
          grantId: grant.id,
          field: grant.field,
          subject: grant.subject,
          grantedTo: grant.grantedTo,
          context_id: grant.id,
          context_type: 'vault.delegation',
        },
      }).catch((err: unknown) => {
        log.error(
          { err: String(err), grantId: grant.id },
          'Bus publish error for vault.delegation.revoked (expiry sweep)',
        );
      });
    }

    // Publish grant revocations before staging housekeeping can fail.
    // Reuse the existing hourly vault job; no second scheduler.
    const appSecretStagingSwept = await sweepExpiredAppSecretStaging();

    log.info(
      { swept: swept.length, keyMaterialErased: erasedGrantIds.length },
      'Vault grant expiry sweep complete',
    );

    return NextResponse.json({
      ok: true,
      swept: swept.length,
      keyMaterialErasedCount: erasedGrantIds.length,
      appSecretStagingSwept,
      grantIds: swept.map((g) => g.id),
    });
  } catch {
    // Staging provider errors may contain operator input.
    log.error({}, 'Vault grant expiry sweep failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export const GET = inDatabaseLane('cron', handleGet);
