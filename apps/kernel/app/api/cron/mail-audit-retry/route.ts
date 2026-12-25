import { inDatabaseLane } from '@imajin/db/server';
import { NextResponse } from 'next/server';
import { requireCronAuth } from '@/src/cron/auth';
import { retryMailAudits } from '@/src/lib/mail/audit';

export const dynamic = 'force-dynamic';

async function handleGet(request: Request) {
  const denied = await requireCronAuth(request);
  if (denied) return denied;
  try {
    return NextResponse.json({ ok: true, ...await retryMailAudits() });
  } catch {
    return NextResponse.json({ error: 'Mail audit retry unavailable' }, { status: 500 });
  }
}

export const GET = inDatabaseLane('mail-audit', handleGet);
