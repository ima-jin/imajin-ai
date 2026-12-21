import { bindExistingAgentOwner } from '@/src/lib/auth/agent-owner-binding';
import { ownerActionResponse } from '@/src/lib/auth/agent-owner-route';

export const dynamic = 'force-dynamic';
export function POST(request: Request) {
  return ownerActionResponse(request, bindExistingAgentOwner, 'Owner binding unavailable');
}
