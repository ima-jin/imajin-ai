/** Owner MCP entrypoint; explicit surfaces import the registry-free dispatcher. */
// Keep owner tool dependencies narrow enough for source-graph inspection.
import { handleMcpRpc as dispatchMcpRpc, type McpSurface } from './dispatcher';
import { discoverResult, type JsonRpcMessage } from './protocol';
import { ALL_TOOLS, toolByName } from './tools';
import type { McpToolContext } from './types';

export type { McpSurface } from './dispatcher';

export async function handleMcpRpc(
  msg: JsonRpcMessage,
  ctx: McpToolContext,
  surface?: McpSurface,
): Promise<object | null> {
  if (surface) return dispatchMcpRpc(msg, ctx, surface);
  // Keep the owner's indexed lookup (including its last-entry-wins semantics).
  const tool = msg.method === 'tools/call' && typeof msg.params?.name === 'string'
    ? toolByName(msg.params.name) : undefined;
  let tools = ALL_TOOLS;
  if (msg.method === 'tools/call') tools = tool ? [tool] : [];
  return dispatchMcpRpc(msg, ctx, { tools, discovery: discoverResult() });
}
