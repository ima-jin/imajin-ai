import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

vi.mock('@/src/lib/cards', () => ({ cardRegistry: { describe: () => [] } }));
vi.mock('../service', () => ({ readInventory: vi.fn() }));
vi.mock('@/src/lib/mcp/agent-binding', () => ({
  mcpCredentialContext: vi.fn(async (ctx: { did: string }) => ({ ownerDid: ctx.did })),
}));
import { GET } from '../../../../app/tailscale/api/spec/route';
import { GET as rootSpec } from '../../../../app/spec/route';
import { tailscaleTools } from '../../mcp/tools/tailscale';
import { readInventory } from '../service';
import { getConnector } from '../../kernel/connector-registry';
import type { McpToolContext } from '../../mcp/types';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
afterEach(() => vi.restoreAllMocks());
describe('published spec and plugin contract', () => {
  it('publishes the full inventory schema in both /spec and the service spec', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const spec = parse(await GET().text());
    expect(spec.paths['/tailscale/api/inventory'].get.responses['200'].content['application/json'].schema.$ref)
      .toBe('#/components/schemas/TailnetInventory');
    expect(spec.components.schemas.TailnetInventory.properties.devices.items.properties.online.type).toEqual(['boolean', 'null']);
    expect(spec.paths['/tailscale/api/seal'].post.requestBody.content['application/json'].schema.properties.clientSecret.writeOnly).toBe(true);
    expect(parse(await rootSpec().text()).paths['/tailscale/api/webhook']).toBeTruthy();
    expect(readFileSync(`${root}/instrumentation.ts`, 'utf8')).toContain('startTailnetPoller()');
  });
  it('registers the structured connector and plugin read tool with no write surface', async () => {
    expect(getConnector('tailscale')).toMatchObject({
      backendPending: false, credentialUi: { form: 'tailscale-oauth' }, tokenRoute: '/tailscale/api/seal',
      scopes: [expect.objectContaining({ name: 'tailscale:read' })],
    });
    const tool = tailscaleTools[0];
    expect(tailscaleTools).toHaveLength(1);
    expect(tool.requiredScope).toBe('tailscale:read');
    vi.mocked(readInventory).mockResolvedValueOnce({ devices: [], stale: true } as never);
    await tool.handler({}, { did: 'did:imajin:org' } as McpToolContext);
    expect(readInventory).toHaveBeenCalledWith('did:imajin:org');
    vi.mocked(readInventory).mockRejectedValueOnce(new Error('no grant'));
    await expect(tool.handler({}, { did: 'did:imajin:org' } as McpToolContext)).rejects.toThrow('no grant');
  });
});
