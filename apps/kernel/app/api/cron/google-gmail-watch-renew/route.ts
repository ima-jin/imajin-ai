import { inDatabaseLane } from '@imajin/db/server';
import { NextRequest, NextResponse } from 'next/server';
import { createLogger } from '@imajin/logger';
import { listActiveGrantConnections } from '@/src/lib/google/connector';
import { listWatchExpirations, watch } from '@/src/lib/google/gmail';
import { requireCronAuth } from '@/src/cron/auth';
import { forEachSequential } from '@/src/lib/async/sequential';

const log = createLogger('kernel');

/** This route reads live DB state per invocation and must never be statically prerendered. */
export const dynamic = 'force-dynamic';

/** Renew a watch when it expires within this window (Google's own TTL is ~7 days). */
const RENEWAL_WINDOW_MS = 24 * 60 * 60 * 1000;

interface RenewResult {
  ownerDid: string;
  slot: string;
}

interface RenewFailure {
  ownerDid: string;
  slot: string;
  error: string;
}

/**
 * GET /api/cron/google-gmail-watch-renew — Gmail `users.watch` renewal sweep (#2144).
 *
 * Google expires a Gmail push subscription after ~7 days regardless of
 * activity. Scheduled daily (see src/cron/schedule.ts) — well inside the renewal
 * window — so a watch is renewed long before it lapses into "no more
 * pushes, and nothing tells you why". Protected by
 * `Authorization: Bearer {CRON_SECRET}`, same pattern as every other cron
 * route (see `quickbooks-reconcile/route.ts`).
 *
 * Enumerates every DID with an active `google:gmail:read` grant — not just
 * DIDs with a prior watch row — so a grant that was never watched (e.g. the
 * owner granted the scope but no tool called `google_gmail_watch` yet) still
 * gets picked up.
 */
async function handleGet(request: NextRequest) {
  // Fail closed (#2550): 503 when CRON_SECRET is unset, 401 on a wrong bearer.
  const denied = await requireCronAuth(request);
  if (denied) return denied;

  try {
    const owners = await listActiveGrantConnections('google:gmail:read');
    const expirations = new Map(
      (await listWatchExpirations()).map((row) => [`${row.ownerDid}|${row.slot}`, row.expiration]),
    );

    const now = Date.now();
    const dueForRenewal = owners.filter(({ ownerDid, slot }) => {
      const expiration = expirations.get(`${ownerDid}|${slot}`);
      return !expiration || expiration.getTime() - now <= RENEWAL_WINDOW_MS;
    });

    const results: RenewResult[] = [];
    const failures: RenewFailure[] = [];

    // Sequential on purpose: one Gmail API call at a time keeps the sweep under Google's per-user rate limits.
    await forEachSequential(dueForRenewal, async ({ ownerDid, slot }) => {
      try {
        await watch(ownerDid, slot);
        results.push({ ownerDid, slot });
      } catch (err) {
        log.error({ err: String(err), ownerDid }, 'Gmail watch renewal: owner failed');
        failures.push({ ownerDid, slot, error: String(err) });
      }
    });

    log.info(
      { owners: owners.length, dueForRenewal: dueForRenewal.length, renewed: results.length, failed: failures.length },
      'Gmail watch renewal sweep complete',
    );

    return NextResponse.json({ ok: true, owners: owners.length, renewed: results.length, results, failures });
  } catch (error) {
    log.error({ err: String(error) }, 'Gmail watch renewal sweep failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export const GET = inDatabaseLane('cron', handleGet);
