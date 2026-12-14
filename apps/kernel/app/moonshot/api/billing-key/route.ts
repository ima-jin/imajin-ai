import { createConnectorTokenRoutes } from '@/src/lib/kernel/connector-token-route';
import { kimiBilling } from '@/src/lib/usage/billed/statement-connectors';

export const dynamic = 'force-dynamic';
export const { GET, POST, DELETE, OPTIONS } = createConnectorTokenRoutes({
  name: 'Kimi Billing',
  ...kimiBilling,
});
