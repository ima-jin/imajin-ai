import { timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { getInternalSecret } from '../vault/internal-secret';
import { OPS_EVENTS_KEY_PURPOSE } from './ops-events-purpose';

function matches(supplied: string | null, expected: string | undefined): boolean {
  return Boolean(supplied && expected && Buffer.byteLength(supplied) === Buffer.byteLength(expected)
    && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)));
}

/** This credential can authorize only this method/path, even if reused by mistake. */
export async function authorizeOpsEvent(request: NextRequest): Promise<boolean> {
  if (request.method !== 'POST' || request.nextUrl.pathname !== '/jin/api/internal/ops-events') return false;
  // Preserve existing kernel-owned callers, without distributing their key.
  if (matches(request.headers.get('x-internal-key'), process.env.AUTH_INTERNAL_API_KEY)) return true;
  const supplied = request.headers.get('x-ops-events-key');
  if (!supplied) return false;
  try {
    return matches(supplied, await getInternalSecret(OPS_EVENTS_KEY_PURPOSE));
  } catch {
    // Missing custody is a refusal; never log vault errors or token material.
    return false;
  }
}
