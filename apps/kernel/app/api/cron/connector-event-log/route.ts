import { inDatabaseLane } from '@imajin/db/server';
import { NextResponse, type NextRequest } from 'next/server';
import { requireCronAuth } from '@/src/cron/auth';
import { pollEventLogs } from '@/src/lib/kernel/event-log';

export const dynamic = 'force-dynamic';

async function handleGet(request: NextRequest) {
  const denied = await requireCronAuth(request);
  if (denied) return denied;
  try {
    const outcome = await pollEventLogs();
    return NextResponse.json({ ok: true, ...outcome });
  } catch {
    return NextResponse.json({ error: 'Event-log polling unavailable' }, { status: 503 });
  }
}

export const GET = inDatabaseLane('cron', handleGet);
