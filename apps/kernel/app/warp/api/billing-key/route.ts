import { createConnectorTokenRoutes } from '@/src/lib/kernel/connector-token-route';
import { warpBilling } from '@/src/lib/usage/billed/statement-connectors';

export const dynamic = 'force-dynamic';
export const { GET, POST, DELETE, OPTIONS } = createConnectorTokenRoutes({
  name: 'Warp Billing',
  ...warpBilling,
});
