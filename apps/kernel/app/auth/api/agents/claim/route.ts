import { claimSelfOwnedAgent } from '@/src/lib/auth/agent-owner-claim';
import { ownerActionResponse } from '@/src/lib/auth/agent-owner-route';

export const dynamic = 'force-dynamic';
export function POST(request: Request) {
  return ownerActionResponse(request, claimSelfOwnedAgent, 'Owner claim unavailable');
}
