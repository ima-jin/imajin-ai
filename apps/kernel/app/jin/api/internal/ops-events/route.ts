import { NextRequest, NextResponse } from 'next/server';
import { parseLivenessEvent } from '@/src/lib/jin/ops-liveness-contract';
import { recordLivenessEvent } from '@/src/lib/jin/ops-liveness';
import { authorizeOpsEvent } from '@/src/lib/jin/ops-events-auth';

export async function POST(request: NextRequest) {
  if (!await authorizeOpsEvent(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const text = await request.text();
  if (text.length > 4096) return NextResponse.json({ error: 'Event too large' }, { status: 413 });
  let event;
  try { event = parseLivenessEvent(JSON.parse(text)); }
  catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (!event) return NextResponse.json({ error: 'Invalid liveness event' }, { status: 400 });
  try {
    await recordLivenessEvent(event);
    return NextResponse.json({ ok: true });
  } catch {
    // Probe retains and redelivers the receipt. No raw error may reach logs.
    return NextResponse.json({ error: 'Ops event unavailable' }, { status: 503 });
  }
}
