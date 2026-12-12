import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { eq, SQL } from 'drizzle-orm';
import type { VaultFile } from '@imajin/vault-core';

vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
const h = vi.hoisted(() => ({
  db: null as unknown, auth: {} as Record<string, unknown>, seeds: [] as string[],
  vault: { version: 1, entries: [] } as VaultFile,
  saveError: false, log: vi.fn(), publish: vi.fn(),
}));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), ...await import('@/src/db/schemas/registry'),
  ...await import('@/src/db/schemas/vault'),
  get db() { return h.db; },
}));
vi.mock('@imajin/auth', async original => {
  const actual = await original<typeof import('@imajin/auth')>();
  return { ...actual, requireAuth: vi.fn(async () => h.auth), generateKeypair: () => {
    const keys = actual.generateKeypair();
    h.seeds.push(keys.privateKey);
    return keys;
  } };
});
vi.mock('@imajin/bus', () => ({ publish: h.publish }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: vi.fn() }));
vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ debug: h.log, info: h.log, warn: h.log, error: h.log }),
}));
vi.mock('@/src/lib/vault/vault-repository', () => ({
  getVaultRepository: () => ({
    load: async () => structuredClone(h.vault),
    save: async (vault: VaultFile) => {
      if (h.saveError) throw new Error(h.seeds.at(-1));
      h.vault = structuredClone(vault);
    },
  }),
}));
vi.mock('../did-connections', () => ({ getDidConnectionStates: vi.fn().mockResolvedValue(new Map()) }));

import { canonicalize, crypto, generateKeypair } from '@imajin/auth';
import { identities, identityMembers, attestations, channelLinks, delegationGrants } from '@/src/db/schemas/auth';
import { registryApps } from '@/src/db/schemas/registry';
import { vaultDelegationGrants, vaultOwnerEnvelopes, vaultGrantRequests } from '@/src/db/schemas/vault';
import { POST as create, GET as list } from '@/app/auth/api/agents/instances/route';
import { POST as transition, GET as detail } from '@/app/auth/api/agents/instances/[id]/route';
import { _resetSealingCache, getNodeSigningIdentity, getNodeXPrivateKey } from '@/src/lib/vault/sealing';
import { _applyDelegationGrant, vaultService, loadAndUnsealByGrantee, fetchGrantSecret } from '@/src/lib/vault';
import { listServiceOf, listServingAgents } from '../agent-service';
import { resolveAgentAuthority } from '../agent-authority';
import { instanceEventProof, projectInstance, verifyInstanceEvent, type InstanceEvent } from '../instance-events';
import { prepareInstanceEvent } from '../instance-event-signing';
import { ceremonyAttestationRejection } from '../ceremony-attestation-types';
import { isPrivateCustodyField } from '@/src/lib/vault/field-grammar';
import { createInstance, validateInstanceInput } from '../instance-registry';
import { getKernelSigningKeyDocument } from '../kernel-signing-key';
import { instanceBindings } from '../instance-bindings';
import { mintSealedAgentIdentity } from '../agent-identity';

const HUMAN = 'did:imajin:instance-human';
const ORG = 'did:imajin:instance-business';
const OTHER = 'did:imajin:instance-other';
const nodeKeys = generateKeypair();
const tables = [identities, identityMembers, attestations, channelLinks, registryApps,
  delegationGrants, vaultDelegationGrants, vaultOwnerEnvelopes, vaultGrantRequests];
let client: PGlite;
let database: ReturnType<typeof drizzle>;
let responses: unknown[];
const input = { name: 'Staff Jin', template: 'artifactadsinc/artifact-jin@main:templates/staff-jin', target: 'owner-box', harness: 'openclaw' };
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (body: unknown = input, method = 'POST') => new Request('https://kernel.test/auth/api/agents/instances', {
  method, headers: { 'content-type': 'application/json', 'x-acting-as': ORG },
  ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
});
async function json(response: Response) {
  const body = await response.json();
  responses.push(body);
  return body;
}
async function created(overrides: Record<string, unknown> = {}) {
  const response = await create(request({ ...input, ...overrides }));
  expect(response.status).toBe(201);
  expect(response.headers.get('cache-control')).toContain('no-store');
  return json(response);
}
async function change(id: string, action: string, status = 200) {
  const response = await transition(request({ action }), context(id));
  expect(response.status).toBe(status);
  return json(response);
}
function ddl(table: PgTable) {
  const config = getTableConfig(table);
  const columns = config.columns.map(column => {
    let fallback = '';
    if (['issued_at', 'created_at', 'updated_at'].includes(column.name)) fallback = ' DEFAULT now()';
    else if (typeof column.default === 'string') fallback = ` DEFAULT '${column.default}'`;
    else if (typeof column.default === 'boolean') fallback = ` DEFAULT ${column.default}`;
    else if (column.default instanceof SQL) fallback = ` DEFAULT ${new PgDialect().sqlToQuery(column.default).sql}`;
    else if (column.default !== undefined) fallback = ` DEFAULT '${JSON.stringify(column.default)}'`;
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${fallback}`;
  });
  return `CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(',')})`;
}
beforeAll(async () => {
  client = new PGlite();
  await client.waitReady;
  await client.exec(`CREATE SCHEMA auth; CREATE SCHEMA kernel; CREATE SCHEMA registry;
    CREATE FUNCTION pg_advisory_xact_lock(bigint) RETURNS void LANGUAGE SQL AS 'SELECT';`);
  for (const table of tables) await client.exec(ddl(table));
  await client.exec(`
    CREATE UNIQUE INDEX identities_handle_unique ON auth.identities(handle);
    CREATE UNIQUE INDEX agent_app_did ON registry.apps(app_did);
    CREATE UNIQUE INDEX channel_pair ON auth.channel_links(channel, channel_uid, app_did);
    CREATE UNIQUE INDEX owner_field ON kernel.vault_owner_envelopes(field, key_id);
  `);
  database = drizzle(client);
  h.db = database;
});
afterAll(async () => { await client.close(); });
beforeEach(async () => {
  vi.clearAllMocks();
  responses = [];
  h.seeds = [];
  h.vault = { version: 1, entries: [] };
  h.saveError = false;
  h.publish.mockResolvedValue({});
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected runtime RPC')));
  vi.stubEnv('AUTH_PRIVATE_KEY', nodeKeys.privateKey);
  vi.stubEnv('VAULT_OWNER_X_PUB', '');
  vi.stubEnv('VAULT_OWNER_ED_PUB', '');
  _resetSealingCache();
  for (const table of tables) {
    const config = getTableConfig(table);
    await client.exec(`TRUNCATE "${config.schema}"."${config.name}"`);
  }
  await database.insert(identities).values([
    { id: HUMAN, publicKey: 'human-public', scope: 'actor', subtype: 'human', tier: 'established', handle: 'personal' },
    { id: ORG, publicKey: 'org-public', scope: 'business', tier: 'established', handle: 'business' },
    { id: OTHER, publicKey: 'other-public', scope: 'business', tier: 'established', handle: 'other' },
  ]);
  h.auth = { identity: { id: HUMAN, scope: 'actor', subtype: 'human', handle: 'personal', actingAs: ORG, actingAsRole: 'owner' } };
});
afterEach(async () => {
  const persisted = await Promise.all(tables.map(table => database.select().from(table)));
  const visible = JSON.stringify([responses, persisted, h.vault, h.log.mock.calls, h.publish.mock.calls]);
  expect(h.seeds.some(seed => visible.includes(seed)), 'Agent private material escaped custody').toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetSealingCache();
});

describe('business agent instance registry', () => {
  it('commits through the shared registry primitive', async () => {
    const result = await createInstance(ORG, HUMAN, validateInstanceInput(input));
    responses.push(result);
    expect(result.instance.ownerDid).toBe(ORG);
  });
  it.each(['owner-box', 'imajin-ml'])('creates a distinct sealed agent for %s with business defaults, never personal context', async target => {
    const { instance, event } = await created({ target });
    expect(instance).toMatchObject({ ownerDid: ORG, serviceOf: [ORG], handle: 'business-jin', state: 'created', target });
    expect(instance.agentDid !== ORG && instance.agentDid !== HUMAN).toBe(true);
    expect(event.payload).toMatchObject({ actorDid: HUMAN, ownerDid: ORG, template: input.template, target, harness: 'openclaw' });
    expect(verifyInstanceEvent(event)).toBe(true);
    expect(await listServiceOf(instance.agentDid)).toEqual([ORG]);
    expect(await listServingAgents(ORG)).toMatchObject([{ did: instance.agentDid }]);
    expect(await database.select().from(identityMembers)).toEqual([]);
    expect(await resolveAgentAuthority(instance.agentDid, ORG)).toEqual({ allowed: false, via: 'none' });
    const [grant] = await database.select().from(vaultDelegationGrants);
    expect(grant).toMatchObject({ subject: ORG, grantedTo: getNodeSigningIdentity().senderDid, oneTime: false, status: 'active' });
    expect(isPrivateCustodyField(grant.field)).toBe(true);
    const entry = (await vaultService.get(grant.field))!;
    const seed = await _applyDelegationGrant(entry, grant, getNodeXPrivateKey(), entry.senderPubkey);
    expect(crypto.getPublicKey(seed!)).toBe((await database.select().from(identities).where(eq(identities.id, instance.agentDid)))[0].publicKey);
    await expect(loadAndUnsealByGrantee(grant.field, grant.grantedTo)).rejects.toThrow('in-process purpose grant');
    const fetched = await fetchGrantSecret({ grantId: grant.id, granteeDid: grant.grantedTo });
    expect(fetched.status).not.toBe('ok');
    expect(Object.keys(instance).sort()).toEqual(['agentDid', 'handle', 'harness', 'instanceId', 'name', 'ownerDid', 'sequence', 'serviceOf', 'state', 'target', 'template'].sort());
  });

  it('retains all signed transitions, hides destroyed instances and permits history inspection', async () => {
    const { instance, event } = await created({ harness: 'nanoclaw' });
    const id = instance.instanceId;
    const start = await change(id, 'start');
    const retry = await change(id, 'start');
    expect(retry).toEqual(start);
    const stop = await change(id, 'stop');
    const destroy = await change(id, 'destroy');
    expect(await change(id, 'destroy')).toEqual(destroy);
    await change(id, 'start', 409);
    expect(await json(await list(request(undefined, 'GET')))).toEqual({ instances: [] });
    const history = await json(await detail(request(undefined, 'GET'), context(id)));
    expect(history.events).toEqual([event, start.event, stop.event, destroy.event]);
    expect(await listServiceOf(instance.agentDid)).toEqual([]);
    expect(await listServingAgents(ORG)).toEqual([]);
    expect((await database.select().from(identities)).some(row => row.id === instance.agentDid)).toBe(true);
    expect((await database.select().from(vaultDelegationGrants))).toHaveLength(1);
    for (const [index, signed] of history.events.entries()) {
      expect(verifyInstanceEvent(signed)).toBe(true);
      expect(signed.payload).toMatchObject({ sequence: index, template: input.template, target: input.target, harness: 'nanoclaw' });
    }
    const rows = (await database.select().from(attestations)).filter(row => row.contextType === 'agent.instance');
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(crypto.verifySync(row.signature, canonicalize({
        subject_did: row.subjectDid, type: row.type, context_id: row.contextId, context_type: row.contextType,
        payload: row.payload, issued_at: row.issuedAt.getTime(),
      }), nodeKeys.publicKey)).toBe(true);
      expect(row.attestationStatus).toBeNull();
    }
    for (const [type, envelope] of h.publish.mock.calls) {
      expect(verifyInstanceEvent({ type, ...envelope })).toBe(true);
    }
  });

  it('admits business admins, mints many distinct agents and restarts only from live states', async () => {
    h.auth = { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'admin' } };
    const first = await created({ handle: 'first-jin' });
    const second = await created({ handle: 'second-jin' });
    expect(first.instance.agentDid).not.toBe(second.instance.agentDid);
    expect(first.instance.instanceId).not.toBe(second.instance.instanceId);
    expect((await json(await list(request(undefined, 'GET')))).instances).toHaveLength(2);
    const id = first.instance.instanceId;
    await change(id, 'start');
    const stopped = await change(id, 'stop');
    expect(await change(id, 'stop')).toEqual(stopped);
    await change(id, 'start');
    await change(id, 'destroy');
    await change(second.instance.instanceId, 'destroy');
    expect(await listServiceOf(first.instance.agentDid)).toEqual([]);
  });
  it('does not fall back to the human handle when the business has none', async () => {
    await database.update(identities).set({ handle: null }).where(eq(identities.id, ORG));
    expect((await create(request())).status).toBe(400);
    const { instance } = await created({ handle: 'explicit-jin' });
    expect(instance.handle).toBe('explicit-jin');
  });
  it('the sealed mint primitive independently refuses a non-business owner', async () => {
    await expect(database.transaction(tx => mintSealedAgentIdentity({
      actingDid: HUMAN, handle: 'personal-jin',
    }, tx as never))).rejects.toMatchObject({ status: 403 });
    expect(h.seeds).toHaveLength(0);
  });
  it('publishes a separate envelope so bus mutations cannot corrupt a signed response', async () => {
    h.publish.mockImplementation(async (_type, envelope) => { envelope.payload.runtimeHint = 'not-signed'; });
    const { event } = await created();
    expect(verifyInstanceEvent(event)).toBe(true);
    expect(event.payload.runtimeHint).toBeUndefined();
  });

  it.each(['actor', 'community', 'family'])('refuses a stored non-business scope %s before mint or publish', async scope => {
    await database.update(identities).set({ scope }).where(eq(identities.id, ORG));
    const response = await create(request());
    expect(response.status).toBe(403);
    expect(h.seeds).toHaveLength(0);
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('refuses the signed-in personal DID when no business acting context exists', async () => {
    h.auth = { identity: { id: HUMAN, scope: 'actor', subtype: 'human', handle: 'personal' } };
    expect((await create(request())).status).toBe(403);
    expect(h.seeds).toHaveLength(0);
  });
  it.each([
    { error: 'Unauthenticated', status: 401 },
    { error: 'Denied act-as', status: 403 },
    { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'member' } },
    { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'agent' } },
    { identity: { id: HUMAN, actingFor: ORG } },
    { identity: { id: HUMAN, subtype: 'agent', actingAs: ORG, actingAsRole: 'owner' } },
  ])('refuses authentication/delegation boundary %j without writes', async auth => {
    h.auth = auth;
    const expected = 'status' in auth ? auth.status : 403;
    expect((await create(request())).status).toBe(expected);
    expect((await list(request(undefined, 'GET'))).status).toBe(expected);
    expect((await transition(request({ action: 'destroy' }), context('unknown'))).status).toBe(expected);
    expect((await detail(request(undefined, 'GET'), context('unknown'))).status).toBe(expected);
    expect(h.seeds).toHaveLength(0);
    expect(h.publish).not.toHaveBeenCalled();
  });
  it.each([null, [], {}, { ...input, name: '' }, { ...input, name: ' ' }, { ...input, name: 'x'.repeat(101) },
    { ...input, name: 1 }, { ...input, handle: '' }, { ...input, handle: 'ab' }, { ...input, handle: 'x'.repeat(65) },
    { ...input, handle: 'Bad-jin' }, { ...input, handle: 'agent' }, { ...input, handle: 1 },
    { ...input, target: 'vm' }, { ...input, harness: 'shell' }, { ...input, ownerDid: HUMAN },
    { ...input, template: '' }, { ...input, template: 1 }, { ...input, template: 'x'.repeat(513) },
    { ...input, template: 'https://github.com/a/b' }, { ...input, template: 'a/b@main:../bad' },
    { ...input, template: 'a/b@main:a//b' }, { ...input, template: 'a/b@main:./bad' },
    { ...input, template: 'a/b@main:a;echo' }, { ...input, template: undefined },
    { ...input, target: undefined }, { ...input, harness: undefined },
  ])('rejects invalid create input without minting: %j', async body => {
    expect((await create(request(body))).status).toBe(400);
    expect(h.seeds).toHaveLength(0);
  });
  it('rejects malformed JSON', async () => {
    expect((await create(new Request('https://kernel.test', { method: 'POST', body: '{' }))).status).toBe(400);
  });
  it.each([null, [], {}, { action: 'restart' }, { action: 1 }, { action: 'start', target: 'owner-box' }])('rejects invalid action %j', async body => {
    expect((await transition(request(body), context('unknown'))).status).toBe(400);
  });
  it('refuses stop before start and foreign or missing instance ids', async () => {
    const { instance } = await created();
    await change(instance.instanceId, 'stop', 409);
    await change('missing', 'start', 404);
    h.auth = { identity: { id: HUMAN, actingAs: OTHER, actingAsRole: 'admin' } };
    await change(instance.instanceId, 'destroy', 404);
    expect((await detail(request(undefined, 'GET'), context(instance.instanceId))).status).toBe(404);
    expect(await json(await list(request(undefined, 'GET')))).toEqual({ instances: [] });
  });
  it('refuses suspended businesses and duplicate handles', async () => {
    await created();
    expect((await create(request())).status).toBe(409);
    await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, ORG));
    expect((await create(request({ ...input, handle: 'second-jin' }))).status).toBe(403);
  });
  it('rolls back identity, grants and lifecycle if vault persistence fails; diagnostics stay redacted', async () => {
    h.saveError = true;
    const response = await create(request());
    expect(response.status).toBe(503);
    expect(await json(response)).toEqual({ error: 'Instance operation unavailable' });
    expect(await database.select().from(vaultDelegationGrants)).toEqual([]);
    expect(await database.select().from(attestations)).toEqual([]);
    expect(await database.select().from(identities)).toHaveLength(3);
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('fails closed under Tier 1 rather than committing an unsealed identity', async () => {
    vi.stubEnv('VAULT_OWNER_X_PUB', crypto.generateKeypair().publicKey);
    vi.stubEnv('VAULT_OWNER_ED_PUB', crypto.generateKeypair().publicKey);
    expect((await create(request())).status).toBe(503);
    expect(await database.select().from(identities)).toHaveLength(3);
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('keeps committed events replayable after bus delivery failure', async () => {
    h.publish.mockRejectedValue(new Error('transport unavailable'));
    const { instance } = await created();
    const history = await json(await detail(request(undefined, 'GET'), context(instance.instanceId)));
    expect(history.events).toHaveLength(1);
    expect(verifyInstanceEvent(history.events[0])).toBe(true);
    await change(instance.instanceId, 'start');
    const failures = h.log.mock.calls.filter(call => call[1] === 'Instance event delivery failed; replay signed history');
    expect(failures).toHaveLength(2);
    expect(failures[1][0].deliveryFailures).toBe(failures[0][0].deliveryFailures + 1);
  });
  it('pins verification to the published current node identity, never a self-certified key', async () => {
    const { event } = await created();
    const document = getKernelSigningKeyDocument()!;
    expect(event.payload.signature.keyId).toBe(document.keys.find(key => key.kid === document.current)!.publicKey);
    const other = crypto.generateKeypair();
    for (const issuer of [event.issuer, `did:imajin:${other.publicKey.slice(0, 16)}`]) {
      const unsigned = { ...instanceEventProof(event).unsigned, issuer };
      const sig = crypto.signSync(canonicalize(unsigned), other.privateKey);
      expect(crypto.verifySync(sig, canonicalize(unsigned), other.publicKey)).toBe(true);
      const forged = { ...unsigned, payload: { ...unsigned.payload,
        signature: { keyId: other.publicKey, alg: 'ed25519' as const, sig } } };
      expect(verifyInstanceEvent(forged)).toBe(false);
      expect(() => projectInstance([forged])).toThrow('Invalid instance signature');
    }
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    expect(verifyInstanceEvent(event)).toBe(false);
  });
  it.each([
    { context_type: 'agent.other' }, { context_id: 'other-instance' },
  ])('refuses valid node signatures with the wrong context %j', async patch => {
    const { event } = await created();
    const unsigned = instanceEventProof(event).unsigned;
    Object.assign(unsigned.payload, patch);
    const signed = { ...unsigned, payload: { ...unsigned.payload, signature: {
      keyId: nodeKeys.publicKey, alg: 'ed25519' as const,
      sig: crypto.signSync(canonicalize(unsigned), nodeKeys.privateKey),
    } } };
    expect(verifyInstanceEvent(signed)).toBe(false);
  });
  it('projects live harness and state from signed bindings and removes destroyed instances', async () => {
    const { instance } = await created();
    const binding = () => instanceBindings({ agentDid: instance.agentDid });
    expect(await binding()).toMatchObject([{ ownerDid: ORG, harness: 'openclaw', state: 'created' }]);
    await change(instance.instanceId, 'start');
    expect(await binding()).toMatchObject([{ state: 'started' }]);
    await change(instance.instanceId, 'stop');
    expect(await binding()).toMatchObject([{ state: 'stopped' }]);
    await change(instance.instanceId, 'destroy');
    expect(await binding()).toEqual([]);
  });
  it('refuses signing/storage failure without publishing or unsigned lifecycle state', async () => {
    vi.spyOn(await import('../emit-mechanical-attestation'), 'prepareMechanicalAttestation').mockRejectedValueOnce(new Error('signing failed'));
    expect((await create(request())).status).toBe(503);
    expect((await database.select().from(attestations))).toEqual([]);
    expect(await database.select().from(identities)).toHaveLength(3);
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('detects tampering of every placement selector and forged signature or subject', async () => {
    const { event } = await created();
    for (const field of ['template', 'target', 'harness', 'ownerDid', 'actorDid', 'agentDid']) {
      const tampered = structuredClone(event);
      tampered.payload[field] = 'tampered';
      expect(verifyInstanceEvent(tampered)).toBe(false);
      expect(() => projectInstance([tampered])).toThrow('Invalid instance signature');
    }
    expect(verifyInstanceEvent({ ...event, subject: OTHER })).toBe(false);
    expect(verifyInstanceEvent({ ...event, issuer: OTHER })).toBe(false);
    expect(verifyInstanceEvent({ ...event, payload: null } as unknown as InstanceEvent)).toBe(false);
  });
  it('rejects broken signed history and generic attestation creation of lifecycle types', async () => {
    const { event } = await created();
    const base = instanceEventProof(event).unsigned.payload;
    for (const state of ['created', 'started', 'stopped', 'destroyed'] as const) {
      expect(ceremonyAttestationRejection(`instance.${state}`)).toContain('instance ceremony');
    }
    const next = (patch: Record<string, unknown>, state: 'created' | 'started' = 'started') =>
      prepareInstanceEvent({ ...base, eventId: 'next', sequence: 1, previousEventId: base.eventId, ...patch }, state);
    expect(() => projectInstance([])).not.toThrow();
    const started = (await next({})).event;
    expect(() => projectInstance([started])).toThrow('Missing instance genesis');
    for (const patch of [{ sequence: 2 }, { previousEventId: 'wrong' }, { template: 'a/b@main:p' }]) {
      const invalid = (await next(patch)).event;
      expect(() => projectInstance([event, invalid])).toThrow('Invalid instance history');
    }
    expect(() => projectInstance([event, event])).toThrow();
    expect(() => projectInstance([event, started, started])).toThrow();
    const duplicate = (await next({}, 'created')).event;
    expect(() => projectInstance([event, duplicate])).toThrow('Duplicate instance genesis');
  });
});
