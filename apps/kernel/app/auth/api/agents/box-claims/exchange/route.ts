import { exchangeBoxClaim } from '@/src/lib/auth/box-claims';
import { boxClaimRoute } from '@/src/lib/auth/box-claim-route';

export const dynamic = 'force-dynamic';
export const POST = (request: Request) => boxClaimRoute(request, exchangeBoxClaim);
