import { boxClaimRoute } from '@/src/lib/auth/box-claim-route';
import { boxInstall } from '@/src/lib/auth/box-install';
import { nodeUrl } from '@/src/lib/http/node-url';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return boxClaimRoute(request, async input => boxInstall((await context.params).id, input, nodeUrl()));
}
