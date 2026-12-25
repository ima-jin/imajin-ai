import { inDatabaseLane } from '@imajin/db/server';
import { NextResponse } from 'next/server';
import { requireCronAuth } from '@/src/cron/auth';
import { notifyExpiringOperatorGrants } from '@/src/lib/notify/grant-expiry';

export const dynamic = 'force-dynamic';

async function handleGet(request: Request) {
  const denied = await requireCronAuth(request);
  if (denied) return denied;
  try {
    return NextResponse.json({ ok: true, ...await notifyExpiringOperatorGrants() });
  } catch {
    return NextResponse.json({ error: 'Grant expiry notifications unavailable' }, { status: 500 });
  }
}

export const GET = inDatabaseLane('cron', handleGet);
