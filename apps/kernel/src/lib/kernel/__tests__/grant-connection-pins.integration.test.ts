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
vi.mock('../../github/agent-layers', () => ({
  githubAgentLayers: async () => ({ employeeDid: 'did:imajin:human', orgDid: 'did:imajin:org' }),
}));
vi.mock('@/src/lib/vault/field-status', () => ({ vaultFieldStatus: async () => 'absent' }));
vi.mock('@/src/lib/vault/import-authority', () => ({
  controlsImportOwner: vi.fn(async (actor: string, owner: string) => actor === 'did:imajin:human' && owner === 'did:imajin:org'),
}));
vi.mock('../connector-owner-did', () => ({
  resolveConnectorOwnerDid: async () => ({ ok: true, ownerDid: h.owner, agentDid: h.agent }),
}));
import { connectors } from '@/src/db/schemas/connectors';
import { delegationGrants, delegationGrantCapabilities, delegationGrantEvents, attestations, identities } from '@/src/db/schemas/auth';
import { githubMintAuthority } from '../../github/agent-token-mint';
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
  for (const column of getTableConfig(identities).columns) {
    await harness.client.exec(`ALTER TABLE auth.identities ADD COLUMN IF NOT EXISTS "${column.name}" ${column.getSQLType()}`);
  }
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

async function slot(slotName = 'work', status = 'active', ownerDid = h.owner, provider = 'github', purpose: 'inference' | 'billing' = 'inference') {
  await harness.db.insert(connectors).values({
    id: `${ownerDid}-${provider}-${slotName}`, ownerDid, provider, slot: slotName, label: slotName,
    purpose, status, channel: provider, connectorDid: `did:imajin:${provider}-connector`,
    scopes: [], createdAt: new Date(), updatedAt: new Date(),
  });
}
async function grant(pin: unknown = { github: 'work' }, capabilities = ['github:read']) {
  const result = await issueGrant({
    delegatorDid: h.owner, agentDid: h.agent!, capabilities,
    audience: { type: 'dids', values: [`did:imajin:github-connection:${(pin as { github?: string } | null)?.github ?? 'work'}`] },
    connectionPins: pin,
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
  it.each(['did:imajin:human', 'did:imajin:org'])('refuses the primary/artifactads mismatch and repairs a legacy grant for %s without widening its audience', async owner => {
    h.owner = owner;
    h.principal.mockResolvedValue({ identity: { id: 'did:imajin:human',
      ...(owner === 'did:imajin:org' ? { actingAs: owner } : {}) } });
    await slot('primary');
    await slot('artifactads');
    await harness.client.query(
      'INSERT INTO auth.identities (id, public_key, scope, subtype) VALUES ($1, $2, $3, $4)',
      [h.agent!, 'fixture-public-key', 'actor', 'agent'],
    );
    const prefix = owner === 'did:imajin:org' ? 'github-installation' : 'github-connection';
    const audienceDid = `did:imajin:${prefix}:primary`;
    const audience = { type: 'dids', values: [audienceDid] };
    const body = { agentDid: h.agent, capabilities: ['github:read'], audience, connectionPins: { github: 'primary' } };
    const issue = (input: unknown) => issueRoute(new Request('https://node.test/auth/api/grants', {
      method: 'POST', body: JSON.stringify(input),
    }));
    const rejectedIssue = await issue({ ...body, connectionPins: { github: 'artifactads' } });
    expect(rejectedIssue.status).toBe(400);
    expect(await rejectedIssue.json()).toMatchObject({ error: expect.stringContaining('audience slot primary') });
    expect(await listGrantsForDelegator(owner)).toEqual([]);
    expect(h.signing).not.toHaveBeenCalled();
    const issued = await issue(body);
    expect(issued.status).toBe(201);
    const { grant: created } = await issued.json();
    const params = { params: Promise.resolve({ grantId: created.grantId, capability: 'github:read' }) };
    const put = (connectionPins: unknown) => addRoute(new Request('https://node.test/pin', {
      method: 'PUT', body: JSON.stringify({ connectionPins }),
    }), params);
    const before = await harness.snapshot();
    h.signing.mockClear();
    expect((await put({ github: 'artifactads' })).status).toBe(400);
    expect(await harness.snapshot()).toEqual(before);
    expect(h.signing).not.toHaveBeenCalled();
    const selection = { grantId: created.grantId, ownerDid: owner, audienceDid };
    const mint = (github = selection) => githubMintAuthority({
      appDid: h.agent!, scopes: ['github:read'], github,
      authorization: { issuerDid: h.agent!, subjectDid: h.agent!, type: 'app.authorized',
        revokedAt: null, expiresAt: null, payload: { scopes: ['github:read'] } },
    });
    expect(await mint()).toMatchObject({ githubGrant: selection });
    // Reproduce a pre-fix row without changing its original audience.
    await harness.db.update(delegationGrants).set({ connectionPins: { github: 'artifactads' } })
      .where(eq(delegationGrants.id, created.grantId));
    expect(await mint()).toMatchObject({ error: 'github_pin_mismatch', status: 403 });
    const [legacy] = await harness.db.select().from(delegationGrants);
    const caps = await harness.db.select().from(delegationGrantCapabilities);
    h.signing.mockClear();
    expect((await put({ github: 'primary' })).status).toBe(200);
    const [repaired] = await harness.db.select().from(delegationGrants);
    expect(repaired).toEqual({ ...legacy, connectionPins: { github: 'primary' }, updatedAt: expect.any(Date) });
    expect(await harness.db.select().from(delegationGrantCapabilities)).toEqual(caps);
    expect(h.signing).toHaveBeenCalledWith(expect.objectContaining({
      type: 'delegation.grant.capability_added',
      payload: expect.objectContaining({ delegatorDid: owner, actorDid: 'did:imajin:human', connectionPins: { github: 'primary' } }),
    }), undefined);
    expect(await mint()).toMatchObject({ githubGrant: selection });
    expect(await mint({ ...selection, audienceDid: `did:imajin:${prefix}:artifactads` }))
      .toMatchObject({ error: 'github_audience_mismatch', status: 403 });
  });
  it.each([
    { type: 'all' },
    { type: 'dids', values: ['did:imajin:other'] },
    { type: 'dids', values: ['did:imajin:github-connection:primary', 'did:imajin:github-connection:work'] },
  ])('refuses a pinned first grant with an unbound or ambiguous audience: %j', async audience => {
    await slot();
    expect(await issueGrant({ delegatorDid: h.owner, agentDid: h.agent!, capabilities: ['github:read'],
      audience, connectionPins: { github: 'work' } })).toMatchObject({ status: 400 });
    expect(await listGrantsForDelegator(h.owner)).toEqual([]);
    expect(h.signing).not.toHaveBeenCalled();
  });
  it.each(['did:imajin:human', 'did:imajin:org'])('expires a pinned grant for %s without losing its pin on read or renewal', async owner => {
    h.owner = owner;
    await slot();
    const id = await grant();
    const params = { agentDid: h.agent!, delegatorDid: owner, capability: 'github:read', grantId: id,
      targetDid: 'did:imajin:github-connection:work' };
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
    h.principal.mockResolvedValue({ identity: { id: 'did:imajin:human', ...(owner === 'did:imajin:org' ? { actingAs: owner } : {}) } });
    await slot();
    const response = await issueRoute(new Request('https://node.test/auth/api/grants', {
      method: 'POST', body: JSON.stringify({ agentDid: h.agent, capabilities: ['github:read'],
        audience: { type: 'dids', values: ['did:imajin:github-connection:work'] }, connectionPins: { github: 'work' } }),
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
    expect(await addGrantCapability({ grantId: id, requestedBy: h.owner, capability: 'github:read', connectionPins: { github: 'work' } })).toEqual({ added: true, connectionPins: { github: 'work' } });
    expect(await addGrantCapability({ grantId: id, requestedBy: h.owner, capability: 'github:write', connectionPins: { github: 'other' } })).toMatchObject({ status: 400 });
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
  it('rejects malformed add bodies and pins for another provider', async () => {
    await slot();
    const id = await grant(null);
    for (const body of ['{', 'null', '[]', '"work"']) {
      const response = await addRoute(new Request('https://node.test/add', { method: 'PUT', body }), {
        params: Promise.resolve({ grantId: id, capability: 'github:write' }),
      });
      expect(response.status).toBe(400);
    }
    expect(await addGrantCapability({ grantId: id, requestedBy: h.owner, capability: 'github:write',
      connectionPins: { google: 'work' } })).toMatchObject({ status: 400 });
  });
  it.each(['did:imajin:human', 'did:imajin:org'])('sets only the audience-matching github:* pin for %s through the signed PUT', async owner => {
    h.owner = owner;
    h.principal.mockResolvedValue({ identity: { id: 'did:imajin:human', ...(owner === 'did:imajin:org' ? { actingAs: owner } : {}) } });
    await slot();
    await slot('artifact');
    await slot('primary', 'active', owner, 'warp');
    const id = await grant({ warp: 'primary' }, ['github:read', 'github:write', 'warp:dispatch']);
    const capabilitiesBefore = await harness.db.select().from(delegationGrantCapabilities);
    for (const pin of ['work']) {
      h.signing.mockClear();
      const response = await addRoute(new Request('https://node.test/repin', {
        method: 'PUT', body: JSON.stringify({ connectionPins: { github: pin } }),
      }), { params: Promise.resolve({ grantId: id, capability: 'github%3Aread' }) });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ added: false, connectionPins: { warp: 'primary', github: pin } });
      expect((await listGrantDetailsForDelegator(owner))[0].connectionPins).toEqual({ warp: 'primary', github: pin });
      expect(await harness.db.select().from(delegationGrantCapabilities)).toEqual(capabilitiesBefore);
      expect(await resolveGrantConnectionPin(owner, h.agent, 'github')).toBe(pin);
      expect(h.signing).toHaveBeenCalledTimes(1);
      expect(h.signing).toHaveBeenCalledWith(expect.objectContaining({
        type: 'delegation.grant.capability_added',
        subjectDid: owner,
        payload: expect.objectContaining({
          grantId: id, capability: 'github:read', delegatorDid: owner, actorDid: 'did:imajin:human',
          connectionPins: { warp: 'primary', github: pin },
        }),
      }), undefined);
    }
    h.signing.mockClear();
    for (const connectionPins of [{ github: 'work' }, null, undefined, {}]) {
      const response = await addRoute(new Request('https://node.test/repin', {
        method: 'PUT', body: JSON.stringify({ connectionPins }),
      }), { params: Promise.resolve({ grantId: id, capability: 'github:read' }) });
      expect(await response.json()).toEqual({ added: false });
    }
    expect(h.signing).not.toHaveBeenCalled();
    expect((await listGrantsForDelegator(owner))[0].connectionPins?.github).toBe('work');
  });
  it.each(['did:imajin:human', 'did:imajin:org'])('refuses a non-owner repin for %s without writes', async owner => {
    h.owner = owner;
    await slot();
    await slot('artifact');
    const id = await grant();
    h.principal.mockResolvedValue({ identity: { id: 'did:imajin:intruder', actingAs: owner } });
    h.signing.mockClear();
    const response = await addRoute(new Request('https://node.test/repin', {
      method: 'PUT', body: JSON.stringify({ connectionPins: { github: 'artifact' } }),
    }), { params: Promise.resolve({ grantId: id, capability: 'github:read' }) });
    expect(response.status).toBe(403);
    expect((await listGrantsForDelegator(owner))[0].connectionPins).toEqual({ github: 'work' });
    expect(h.signing).not.toHaveBeenCalled();
  });
  it('does not use the personal context to modify an org grant even for its controller', async () => {
    h.owner = 'did:imajin:org';
    await slot();
    await slot('artifact');
    const id = await grant();
    h.principal.mockResolvedValue({ identity: { id: 'did:imajin:human' } });
    h.signing.mockClear();
    const response = await addRoute(new Request('https://node.test/repin', {
      method: 'PUT', body: JSON.stringify({ connectionPins: { github: 'artifact' } }),
    }), { params: Promise.resolve({ grantId: id, capability: 'github:read' }) });
    expect(response.status).toBe(403);
    expect((await listGrantsForDelegator(h.owner))[0].connectionPins).toEqual({ github: 'work' });
    expect(h.signing).not.toHaveBeenCalled();
  });
  it('does not repin or resurrect a revoked grant', async () => {
    await slot();
    await slot('artifact');
    const id = await grant();
    await harness.db.update(delegationGrants).set({ status: 'revoked', revokedAt: new Date() })
      .where(eq(delegationGrants.id, id));
    h.signing.mockClear();
    const response = await addRoute(new Request('https://node.test/repin', {
      method: 'PUT', body: JSON.stringify({ connectionPins: { github: 'artifact' } }),
    }), { params: Promise.resolve({ grantId: id, capability: 'github:read' }) });
    expect(response.status).toBe(409);
    expect((await listGrantDetailsForDelegator(h.owner))[0]).toMatchObject({ status: 'revoked', connectionPins: { github: 'work' } });
    expect(h.signing).not.toHaveBeenCalled();
  });
  it('rolls back a repin and its history when signing fails', async () => {
    await slot();
    await slot('artifact');
    const id = await grant();
    await harness.db.update(delegationGrants).set({ connectionPins: { github: 'artifact' } })
      .where(eq(delegationGrants.id, id));
    const events = await harness.db.select().from(delegationGrantEvents);
    const proofs = await harness.db.select().from(attestations);
    h.signing.mockRejectedValueOnce(new Error('signing unavailable'));
    await expect(addRoute(new Request('https://node.test/repin', {
      method: 'PUT', body: JSON.stringify({ connectionPins: { github: 'work' } }),
    }), { params: Promise.resolve({ grantId: id, capability: 'github:read' }) })).rejects.toThrow('signing unavailable');
    expect((await listGrantsForDelegator(h.owner))[0].connectionPins).toEqual({ github: 'artifact' });
    expect(await harness.db.select().from(delegationGrantEvents)).toEqual(events);
    expect(await harness.db.select().from(attestations)).toEqual(proofs);
  });
  it.each(['missing', 'foreign', 'inactive', 'wrong-provider', 'malformed', 'wrong-scope'])('refuses %s repin without changing authority or signing', async scenario => {
    await slot();
    const id = await grant();
    if (scenario === 'foreign') await slot('artifact', 'active', 'did:imajin:foreign');
    if (scenario === 'inactive') await slot('artifact', 'suspended');
    if (scenario === 'wrong-provider') await slot('artifact', 'active', h.owner, 'google');
    const connectionPins = scenario === 'malformed' ? { github: '' }
      : scenario === 'wrong-scope' ? { google: 'artifact' } : { github: 'artifact' };
    h.signing.mockClear();
    const response = await addRoute(new Request('https://node.test/repin', {
      method: 'PUT', body: JSON.stringify({ connectionPins }),
    }), { params: Promise.resolve({ grantId: id, capability: 'github:read' }) });
    expect(response.status).toBe(['malformed', 'wrong-scope'].includes(scenario) ? 400 : 403);
    expect((await listGrantsForDelegator(h.owner))[0].connectionPins).toEqual({ github: 'work' });
    expect(h.signing).not.toHaveBeenCalled();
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
    h.principal.mockResolvedValue({ identity: { id: 'did:imajin:human', ...(owner === 'did:imajin:org' ? { actingAs: owner } : {}) } });
    await slot();
    await slot('primary');
    await slot('billing', 'active', owner, 'github', 'billing');
    await slot('inference', 'active', owner, 'anthropic');
    await slot('removed', 'removed');
    await slot('suspended', 'suspended');
    await slot('foreign', 'active', 'did:imajin:foreign');
    await slot('revoked-at');
    await slot('org-suspended');
    await slot('expired');
    await harness.db.update(connectors).set({ revokedAt: new Date() }).where(eq(connectors.slot, 'revoked-at'));
    await harness.db.update(connectors).set({ orgSuspendedAt: new Date() }).where(eq(connectors.slot, 'org-suspended'));
    await harness.db.update(connectors).set({ expiresAt: new Date(0) }).where(eq(connectors.slot, 'expired'));
    const response = await choices(new Request('https://node.test/auth/api/grants/connections'));
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ ownerDid: owner, connections: [
      { provider: 'github', slot: 'work', label: 'work' }, { provider: 'github', slot: 'primary', label: 'primary' },
      { provider: 'anthropic', slot: 'inference', label: 'inference' },
    ] });
  });
  it('refuses unauthorized picker reads', async () => {
    h.principal.mockResolvedValue({ error: 'Forbidden', status: 403 });
    expect((await choices(new Request('https://node.test/'))).status).toBe(403);
  });
});
