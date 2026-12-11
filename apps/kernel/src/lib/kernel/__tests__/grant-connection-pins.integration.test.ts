/** PGlite coverage for live grant pins on both transports and migration replay. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { createOrgGrantHarness } from '../../auth/__tests__/org-grant-harness';

const h = vi.hoisted(() => ({
  db: null as unknown,
  owner: 'did:imajin:human',
  agent: 'did:imajin:agent' as string | undefined,
  signing: vi.fn(),
  principal: vi.fn(),
}));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'),
  ...await import('@/src/db/schemas/connectors'),
  get db() { return h.db; },
}));
vi.mock('../../auth/emit-mechanical-attestation', () => ({
  prepareMechanicalAttestation: h.signing,
}));
vi.mock('../../auth/grant-principal', () => ({ requireGrantPrincipal: h.principal }));
vi.mock('@/src/lib/vault/import-authority', () => ({
  controlsImportOwner: vi.fn(async (actor: string, owner: string) => actor === 'did:imajin:human' && owner === 'did:imajin:org'),
}));
vi.mock('../connector-owner-did', () => ({
  resolveConnectorOwnerDid: async () => ({ ok: true, ownerDid: h.owner, agentDid: h.agent }),
}));
import { connectors } from '@/src/db/schemas/connectors';
import { delegationGrants, delegationGrantCapabilities } from '@/src/db/schemas/auth';
import { issueGrant, addGrantCapability, introspectGrant, listGrantsForAgent, listGrantsForDelegator, listGrantDetailsForDelegator, renewGrant } from '../../auth/grants';
import { validateConnectionPins, resolveGrantConnectionPin } from '../grant-connection-pins';
import { withToolConnection } from '../../mcp/connection-selector';
import { currentConnectionSlot, withConnectorConnection } from '../connector-connection-context';
import { createConnectorScopeManifestRoute } from '../scope-manifest-route';
import { GET as choices } from '@/app/auth/api/grants/connections/route';
import { POST as issueRoute } from '@/app/auth/api/grants/route';
import { PUT as addRoute } from '@/app/auth/api/grants/[grantId]/capabilities/[capability]/route';
import type { McpTool } from '../../mcp/types';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
let harness: Awaited<ReturnType<typeof createOrgGrantHarness>>;
beforeAll(async () => {
  harness = await createOrgGrantHarness();
  const config = getTableConfig(connectors);
  await harness.client.exec(`CREATE SCHEMA kernel; CREATE TABLE kernel.connectors (${
    config.columns.map(column => `"${column.name}" ${column.getSQLType()}`).join(',')
  })`);
  h.db = harness.db;
});
afterAll(async () => { await harness.close(); });
beforeEach(async () => {
  await harness.reset();
  await harness.client.exec('TRUNCATE kernel.connectors');
  vi.clearAllMocks();
  h.owner = 'did:imajin:human';
  h.agent = 'did:imajin:agent';
  h.principal.mockImplementation(async () => ({ identity: { id: h.owner } }));
  h.signing.mockImplementation(async (input) => ({
    id: `att_${crypto.randomUUID()}`, issuerDid: 'did:imajin:node', subjectDid: input.subjectDid,
    type: input.type, payload: input.payload, signature: 'fixture-signature', issuedAt: new Date(),
  }));
});

async function slot(slotName = 'work', status = 'active', ownerDid = h.owner, provider = 'github') {
  await harness.db.insert(connectors).values({
    id: `${ownerDid}-${provider}-${slotName}`, ownerDid, provider, slot: slotName, label: slotName,
    purpose: 'inference', status, channel: provider, connectorDid: `did:imajin:${provider}-connector`,
    scopes: [], createdAt: new Date(), updatedAt: new Date(),
  });
}
async function grant(pin: unknown = { github: 'work' }, capabilities = ['github:read']) {
  const result = await issueGrant({
    delegatorDid: h.owner, agentDid: h.agent!, capabilities,
    audience: { type: 'all' }, connectionPins: pin,
  });
  if ('error' in result) throw new Error(result.error);
  return result.grant.grantId;
}
function request(selector?: string) {
  return new NextRequest(`https://node.test/github/api/scope-manifest${selector === undefined ? '' : `?slot=${selector}`}`);
}
function transport() {
  const handler = vi.fn(async () => [{ type: 'text' as const, text: currentConnectionSlot('github', h.owner) }]);
  const tool: McpTool = { name: 'github_list_repos', description: 'fixture', inputSchema: {}, handler };
  const read = vi.fn(async () => [currentConnectionSlot('github', h.owner)]);
  const route = createConnectorScopeManifestRoute({
    name: 'GitHub', provider: 'github', validScopes: ['github:read'],
    findManifestAsset: async () => null, readActiveScopes: read, publish: async () => 'asset',
  });
  return { tool: withToolConnection(tool), handler, route, read };
}
const context = () => ({ did: h.owner, appDid: h.agent!, scopes: new Set(['github:read']) });

describe('grant pin lifecycle', () => {
  it.each(['did:imajin:human', 'did:imajin:org'])('expires a pinned grant for %s without losing its pin on read or renewal', async owner => {
    h.owner = owner;
    await slot();
    const id = await grant();
    const params = { agentDid: h.agent!, delegatorDid: owner, capability: 'github:read', grantId: id };
    expect(await introspectGrant(params)).toMatchObject({ authorized: true, grantId: id });
    expect(await resolveGrantConnectionPin(owner, h.agent, 'github')).toBe('work');

    await harness.db.update(delegationGrants).set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(delegationGrants.id, id));
    for (const read of [listGrantsForDelegator, listGrantDetailsForDelegator]) {
      expect(await read(owner)).toEqual([
        expect.objectContaining({ grantId: id, status: 'expired', connectionPins: { github: 'work' } }),
      ]);
    }
    expect(await listGrantsForAgent(h.agent!)).toEqual([]);
    expect(await listGrantsForAgent(h.agent!, true)).toEqual([
      expect.objectContaining({ grantId: id, status: 'expired', renewable: true }),
    ]);
    expect(await introspectGrant(params)).toMatchObject({ authorized: false });
    expect(await resolveGrantConnectionPin(owner, h.agent, 'github')).toBeUndefined();

    expect(await renewGrant({ grantId: id, requestedBy: owner, ttlMs: 30 * 86400000 })).not.toHaveProperty('error');
    expect(await listGrantsForDelegator(owner)).toEqual([
      expect.objectContaining({ grantId: id, status: 'active', connectionPins: { github: 'work' } }),
    ]);
    expect(await introspectGrant(params)).toMatchObject({ authorized: true, grantId: id });
    expect(await resolveGrantConnectionPin(owner, h.agent, 'github')).toBe('work');
  });
  it.each(['did:imajin:human', 'did:imajin:org'])('persists and signs pins for %s through issue and add routes', async owner => {
    h.owner = owner;
    h.principal.mockResolvedValue({ identity: { id: 'did:imajin:human', actingAs: owner } });
    await slot();
    const response = await issueRoute(new Request('https://node.test/auth/api/grants', {
      method: 'POST', body: JSON.stringify({ agentDid: h.agent, capabilities: ['github:read'], audience: { type: 'all' }, connectionPins: { github: 'work' } }),
    }));
    expect(response.status).toBe(201);
    const { grant: issued } = await response.json();
    expect(issued.connectionPins).toEqual({ github: 'work' });
    expect((await listGrantsForDelegator(owner))[0].connectionPins).toEqual({ github: 'work' });
    expect((await listGrantDetailsForDelegator(owner))[0].connectionPins).toEqual({ github: 'work' });
    expect(h.signing).toHaveBeenCalledWith(expect.objectContaining({
      type: 'delegation.grant.issued', payload: expect.objectContaining({ connectionPins: { github: 'work' } }),
    }), undefined);
    const added = await addRoute(new Request('https://node.test/add', { method: 'PUT' }), {
      params: Promise.resolve({ grantId: issued.grantId, capability: 'github:write' }),
    });
    expect(added.status).toBe(200);
    expect(h.signing).toHaveBeenCalledWith(expect.objectContaining({
      type: 'delegation.grant.capability_added', payload: expect.objectContaining({ connectionPins: { github: 'work' } }),
    }), undefined);
  });
  it('adds a pin with a new provider capability without widening or repinning it', async () => {
    await slot();
    await slot('other');
    const id = await grant(null, ['messages:read']);
    expect(await addGrantCapability({ grantId: id, requestedBy: h.owner, capability: 'github:read', connectionPins: { github: 'work' } })).toEqual({ added: true });
    expect(await addGrantCapability({ grantId: id, requestedBy: h.owner, capability: 'github:write', connectionPins: { github: 'other' } })).toMatchObject({ status: 409 });
    expect(await addGrantCapability({ grantId: id, requestedBy: 'did:imajin:intruder', capability: 'github:write', connectionPins: { github: 'work' } })).toMatchObject({ status: 403 });
    expect(await resolveGrantConnectionPin(h.owner, h.agent, 'github')).toBe('work');
  });
  it.each([[], 'work', 1, { github: 1 }, { github: '' }, { github: 'BAD' }, { unknown: 'work' }, { google: 'work' }])('rejects malformed or scope-less pins %j before persistence', async pin => {
    const result = await issueGrant({ delegatorDid: h.owner, agentDid: h.agent!, capabilities: ['github:read'], audience: { type: 'all' }, connectionPins: pin });
    expect(result).toMatchObject({ status: 400 });
    expect(await listGrantsForDelegator(h.owner)).toEqual([]);
    expect(h.signing).not.toHaveBeenCalled();
  });
  it('cannot pin another owner, provider or unregistered primary', async () => {
    await slot('work', 'active', 'did:imajin:other');
    await slot('work', 'active', h.owner, 'google');
    for (const name of ['work', 'primary']) {
      await expect(validateConnectionPins(h.owner, ['github:read'], { github: name })).rejects.toThrow('connection_pin_unavailable');
    }
  });
  it('keeps active capability pins immutable and rejects malformed add bodies', async () => {
    await slot();
    const id = await grant(null);
    expect(await addGrantCapability({ grantId: id, requestedBy: h.owner, capability: 'github:read',
      connectionPins: { github: 'work' } })).toMatchObject({ status: 409 });
    for (const body of ['{', 'null', '[]', '"work"']) {
      const response = await addRoute(new Request('https://node.test/add', { method: 'PUT', body }), {
        params: Promise.resolve({ grantId: id, capability: 'github:write' }),
      });
      expect(response.status).toBe(400);
    }
    expect(await addGrantCapability({ grantId: id, requestedBy: h.owner, capability: 'github:write',
      connectionPins: { google: 'work' } })).toMatchObject({ status: 400 });
  });
});

describe('shared HTTP and MCP pin enforcement', () => {
  it.each(['did:imajin:human', 'did:imajin:org'])('defaults both transports to the pin for %s and refuses all other selectors', async owner => {
    h.owner = owner;
    await slot();
    await slot('primary');
    await grant();
    const t = transport();
    for (const selector of [undefined, 'work']) {
      expect((await t.tool.handler(selector ? { connection: selector } : {}, context()))[0].text).toBe('work');
      expect((await (await t.route.GET(request(selector))).json()).activeScopes).toEqual(['work']);
    }
    for (const selector of ['primary', 'other', '', 'Work', null, 42]) {
      await expect(t.tool.handler({ connection: selector }, context())).rejects.toThrow('connection_pin_mismatch');
      expect((await t.route.GET(request(String(selector)))).status).toBe(403);
    }
    expect(t.handler).toHaveBeenCalledTimes(2);
    expect(t.read).toHaveBeenCalledTimes(2);
    expect(currentConnectionSlot('github', owner)).toBe('primary');
    expect(() => withConnectorConnection('github', owner, 'work', () =>
      withConnectorConnection('github', owner, 'primary', () => null), true)).toThrow('connection_pin_mismatch');
  });
  it.each(['removed', 'suspended', 'revoked', 'expired', 'missing', 'org-suspended', 'revoked-at'])('refuses a %s pinned slot without provider execution or fallback', async status => {
    await slot();
    await slot('primary');
    await grant();
    if (status === 'missing') await harness.db.update(connectors).set({ slot: 'renamed' }).where(eq(connectors.slot, 'work'));
    else if (status === 'expired') await harness.db.update(connectors).set({ expiresAt: new Date(0) }).where(eq(connectors.slot, 'work'));
    else if (status === 'org-suspended') await harness.db.update(connectors).set({ orgSuspendedAt: new Date() }).where(eq(connectors.slot, 'work'));
    else if (status === 'revoked-at') await harness.db.update(connectors).set({ revokedAt: new Date() }).where(eq(connectors.slot, 'work'));
    else await harness.db.update(connectors).set({ status }).where(eq(connectors.slot, 'work'));
    const t = transport();
    await expect(t.tool.handler({}, context())).rejects.toThrow('connection_pin_unavailable');
    expect((await t.route.GET(request())).status).toBe(403);
    expect(t.handler).not.toHaveBeenCalled();
    expect(t.read).not.toHaveBeenCalled();
  });
  it.each([null, '', 'INVALID'])('refuses malformed stored pin %j without falling back to primary', async pin => {
    await slot();
    await grant();
    await harness.client.query('UPDATE auth.delegation_grants SET connection_pins = $1::jsonb', [JSON.stringify({ github: pin })]);
    const t = transport();
    await expect(t.tool.handler({}, context())).rejects.toThrow('connection_pin_invalid');
    expect((await t.route.GET(request())).status).toBe(403);
    expect(t.handler).not.toHaveBeenCalled();
  });
  it('keeps unpinned defaults and explicit choices unchanged', async () => {
    await slot();
    await grant(null);
    const t = transport();
    expect((await t.tool.handler({}, context()))[0].text).toBe('primary');
    expect((await t.tool.handler({ connection: 'work' }, context()))[0].text).toBe('work');
    expect((await (await t.route.GET(request('other'))).json()).activeScopes).toEqual(['other']);
  });
  it('does not let an unpinned sibling or conflicting live pin bypass the constraint', async () => {
    await slot();
    await slot('other');
    await grant();
    await grant(null);
    expect(await resolveGrantConnectionPin(h.owner, h.agent, 'github')).toBe('work');
    await grant({ github: 'other' });
    await expect(resolveGrantConnectionPin(h.owner, h.agent, 'github')).rejects.toThrow('connection_pin_conflict');
  });
  it('refuses withdrawn pinned capabilities and isolates grants by live issuer and grantee', async () => {
    await slot();
    const id = await grant();
    expect(await resolveGrantConnectionPin('did:imajin:other', h.agent, 'github')).toBeUndefined();
    expect(await resolveGrantConnectionPin(h.owner, 'did:imajin:other', 'github')).toBeUndefined();
    expect(await resolveGrantConnectionPin(h.owner, undefined, 'github')).toBeUndefined();
    await harness.db.update(delegationGrantCapabilities).set({ status: 'revoked' });
    await expect(resolveGrantConnectionPin(h.owner, h.agent, 'github')).rejects.toThrow('connection_pin_capability_revoked');
    await harness.db.update(delegationGrantCapabilities).set({ status: 'active' });
    await harness.db.update(delegationGrants).set({ status: 'revoked' }).where(eq(delegationGrants.id, id));
    expect(await resolveGrantConnectionPin(h.owner, h.agent, 'github')).toBeUndefined();
  });
});

describe('acting-identity picker metadata', () => {
  it.each(['did:imajin:human', 'did:imajin:org'])('lists only live non-secret owner-held slots for %s', async owner => {
    h.owner = owner;
    h.principal.mockResolvedValue({ identity: { id: 'did:imajin:human', actingAs: owner } });
    await slot();
    await slot('primary');
    await slot('removed', 'removed');
    await slot('suspended', 'suspended');
    await slot('foreign', 'active', 'did:imajin:foreign');
    const response = await choices(new Request('https://node.test/auth/api/grants/connections'));
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ ownerDid: owner, connections: [
      { provider: 'github', slot: 'work', label: 'work' }, { provider: 'github', slot: 'primary', label: 'primary' },
    ] });
  });
  it('refuses unauthorized picker reads', async () => {
    h.principal.mockResolvedValue({ error: 'Forbidden', status: 403 });
    expect((await choices(new Request('https://node.test/'))).status).toBe(403);
  });
});
