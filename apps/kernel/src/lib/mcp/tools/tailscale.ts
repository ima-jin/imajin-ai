import type { McpTool } from '../types';
import { json } from './utils';
import { readInventory } from '@/src/lib/tailscale/service';
import { mcpCredentialContext } from '../agent-binding';

export const tailscaleTools: McpTool[] = [{
  name: 'tailscale_inventory',
  requiredScope: 'tailscale:read',
  description: 'Read your principal’s opted-in tagged Tailscale machines and freshness marker. Never returns credentials or personal/untagged devices. Stale inventory is not deployment authority.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async handler(_args, ctx) {
    const principal = await mcpCredentialContext(ctx, 'connections');
    return json(await readInventory(principal.ownerDid));
  },
}];
