import { NextResponse } from 'next/server';
import { getClientIP, rateLimit } from '@imajin/config';
import { InstanceError } from './instance-registry';
import { instanceJson } from './instance-route';

/** No exception text or request payload may reach logs or error responses. */
export async function boxClaimRoute(request: Request, action: (input: unknown) => Promise<unknown>, status = 200) {
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    if (rateLimit(`owner-box:${new URL(request.url).pathname}:${getClientIP(request)}`, 60, 60_000).limited) {
      return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers });
    }
    return NextResponse.json(await action(await instanceJson(request)), { status, headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof InstanceError ? error.message : 'Claim operation unavailable' },
      { status: error instanceof InstanceError ? error.status : 503, headers });
  }
}
