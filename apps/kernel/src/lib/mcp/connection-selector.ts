import { listConnectorRegistrations } from '../kernel/connector-registry-store';
import { connectorPurpose } from '../kernel/connection-holding';
import { connectionSlot } from '../kernel/connection-slots';
import { withConnectorConnection } from '../kernel/connector-connection-context';
import type { McpTool } from './types';
import { resolveGrantConnectionPin } from '../kernel/grant-connection-pins';

/** Kept separate from tool execution so future organization selection has one seam. */
export async function resolveToolConnection(
  ownerDid: string,
  provider: string,
  selector?: unknown,
): Promise<string> {
  if (selector === undefined) return 'primary';
  if (typeof selector !== 'string' || !selector.trim()) {
    throw new Error('invalid_connection: connection must be a non-empty slot or label');
  }
  const rows = (await listConnectorRegistrations(ownerDid))
    .filter(row => row.provider === provider && connectorPurpose(row) === 'inference');
  const exact = rows.find((row) => row.slot === selector);
  if (exact?.status === 'removed') throw new Error('connection_removed: Connection removed. Select another connection explicitly.');
  if (exact) return connectionSlot(exact.slot);
  // Legacy primary does not require a registry projection to have been written.
  if (selector === 'primary') return 'primary';
  const matches = rows.filter((row) => row.label === selector);
  if (matches.some((row) => row.status === 'removed')) {
    throw new Error('connection_removed: Connection removed. Select another connection explicitly.');
  }
  if (matches.length === 1) return connectionSlot(matches[0].slot);
  if (matches.length > 1) {
    throw new Error(`ambiguous_connection: '${selector}' matches slots: ${matches.map((row) => row.slot).sort((left, right) => left.localeCompare(right, 'en')).join(', ')}`);
  }
  throw new Error(`unknown_connection: '${selector}' is not a ${provider} connection; available slots: ${rows.map((row) => row.slot).sort((left, right) => left.localeCompare(right, 'en')).join(', ') || 'primary'}`);
}

/** Bind the selected connection once; all nested action/token/grant calls inherit it. */
export function withToolConnection(tool: McpTool): McpTool {
  const provider = ['google', 'github', 'quickbooks'].find((name) => tool.name.startsWith(`${name}_`));
  if (!provider) return tool;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...(tool.inputSchema.properties as Record<string, unknown> | undefined),
        connection: { type: 'string', description: 'Connection slot or unique label (default primary).' },
      },
    },
    async handler(args, ctx) {
      const pin = await resolveGrantConnectionPin(ctx.did, ctx.appDid, provider, args.connection);
      const slot = pin ?? await resolveToolConnection(ctx.did, provider, args.connection);
      const actionArgs = { ...args };
      delete actionArgs.connection;
      return withConnectorConnection(provider, ctx.did, slot, () => tool.handler(actionArgs, ctx), pin !== undefined);
    },
  };
}
