import { memoryStore } from '../../../../../../scripts/__tests__/fixtures/owner-box-store.mjs';
import { fictionalSteps } from '../../../../../../scripts/__tests__/fixtures/fictional-install-steps.mjs';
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
  saveError: false, bootstrapTransport: false, log: vi.fn(), publish: vi.fn(),
}));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), ...await import('@/src/db/schemas/registry'),
  ...await import('@/src/db/schemas/vault'),
  ...await import('@/src/db/schemas/usage'),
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
  withLogger: (_name: string, handler: (request: Request, context: unknown) => unknown) =>
    (request: Request) => handler(request, { log: { debug: h.log, info: h.log, warn: h.log, error: h.log } }),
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
import { identities, identityMembers, attestations, channelLinks, delegationGrants, agentProvisions, challenges, tokens } from '@/src/db/schemas/auth';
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
import { controllersOf } from '../agent-controllers';
import { mintSealedAgentIdentity } from '../agent-identity';
import { POST as issueClaim } from '@/app/auth/api/agents/box-claims/route';
import { POST as exchangeClaim } from '@/app/auth/api/agents/box-claims/exchange/route';
import { POST as approveClaim, DELETE as revokeClaim } from '@/app/auth/api/agents/instances/[id]/claim/route';
import { boxClaimContent, BOX_CLAIM_TTL_MS, boxRecipientContent, boxClaimRevokeContent } from '../box-claim-contract';
import { didFromPublicKey } from '../crypto';
import { requireBoxRecipient } from '../box-claims';
import { requireVaultBoxRecipient } from '@/src/lib/vault/box-recipient';
import { POST as challengeRoute } from '@/app/auth/api/challenge/route';
import { POST as authenticateRoute } from '@/app/auth/api/authenticate/route';
import { POST as validateRoute } from '@/app/auth/api/validate/route';
import { POST as fetchRoute } from '@/app/api/vault/delegation/grants/[grantId]/fetch/route';
import { GET as grantsRoute } from '@/app/api/vault/delegation/grants/route';
import { POST as ackRoute } from '@/app/api/vault/delegation/grants/[grantId]/ack/route';
import { NextRequest } from 'next/server';
import { authenticateBootstrapIdentity, loadFromVault } from '@imajin/auth';
import { sealAndGrantStaticSecret } from '@/src/lib/vault';
import { countersignedMessage } from '@/src/lib/notify/operator-countersign-fields';
import { deriveXKeypairFromEd25519, unsealSecret, unwrapFieldKey } from '@imajin/vault-core';
import { createHash, randomBytes } from 'node:crypto';
import { rateLimit } from '@imajin/config';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runClaim } from '../../../../../../deploy/owner-box/runner.mjs';
import { installMessage } from '../../../../../../deploy/owner-box/install-contract.mjs';
import { POST as redeployInstall } from '@/app/auth/api/agents/instances/[id]/install/route';
import { POST as reportInstall } from '@/app/auth/api/agents/instances/[id]/install/report/route';
import { boxInstall, requestInstall } from '../box-install';
import { runInstall } from '../../../../../../deploy/owner-box/install.mjs';
import { POST as sealTailnet, GET as readTailnet } from '@/app/auth/api/agents/instances/[id]/tailnet/route';
import { parseTailnetSettings } from '../box-tailnet-settings';
import { POST as reportTailnet } from '@/app/auth/api/agents/instances/[id]/tailnet/report/route';
import { POST as confirmTailnet } from '@/app/auth/api/agents/instances/[id]/tailnet/confirm/route';
import { parseTailnetObservation } from '../box-tailnet-observation';
import { tailnetMessage, tailnetReadinessDeclaration } from '../../../../../../deploy/owner-box/tailnet-contract.mjs';
import { publicSshKey } from '../../../../../../scripts/__tests__/fixtures/ssh-public.mjs';
import { sshAccessRule } from '../../../../../../deploy/owner-box/access-contract.mjs';
import { changeProfileSshKey } from '@/src/lib/profile/ssh-keys';
import { GET as boxCards } from '@/app/auth/api/agents/instances/cards/route';
import { boxClaimState } from '../box-claims';
import { usageIncurred } from '@/src/db/schemas/usage';
import { GET as overview } from '@/app/auth/api/agents/instances/overview/route';
import { boxFixture } from '@/src/lib/cards/__tests__/owner-box-fixture';
import { signCustodiedAgentMessage } from '@/src/lib/vault/agent-key-delivery';

const HUMAN = 'did:imajin:instance-human';
const ORG = 'did:imajin:instance-business';
const OTHER = 'did:imajin:instance-other';
const nodeKeys = generateKeypair();
const humanKeys = generateKeypair();
const tables = [identities, identityMembers, attestations, channelLinks, registryApps,
  delegationGrants, agentProvisions, vaultDelegationGrants, vaultOwnerEnvelopes, vaultGrantRequests, usageIncurred, challenges, tokens];
let client: PGlite;
let database: ReturnType<typeof drizzle>;
let responses: unknown[];
const input = { name: 'Sample Jin', template: 'example-org/fictional-jin@main:templates/sample-jin', target: 'owner-box', harness: 'openclaw' };
it('registers a business-owned GitHub Actions box without pretending it is OpenClaw', async () => {
  const result = await created({ harness: 'github-actions' });
  expect(result.instance.harness).toBe('github-actions');
  expect(result.instance.ownerDid).toBe(ORG);
  expect(result.event.payload.actorDid).toBe(HUMAN);
  expect(verifyInstanceEvent(result.event)).toBe(true);
});
it('refuses GitHub Actions on imajin-ml and preserves the personal-context boundary', async () => {
  expect(() => validateInstanceInput({ ...input, harness: 'github-actions', target: 'imajin-ml' })).toThrow();
  h.auth = { identity: { id: HUMAN, scope: 'actor', subtype: 'human' } };
  expect((await create(request({ ...input, harness: 'github-actions' }))).status).toBe(403);
});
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
  await client.exec(`CREATE SCHEMA auth; CREATE SCHEMA kernel; CREATE SCHEMA registry; CREATE SCHEMA usage;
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
  h.bootstrapTransport = false;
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
  vi.restoreAllMocks();
  const persisted = await Promise.all(tables.map(table => database.select().from(table)));
  const visible = JSON.stringify([responses, persisted, h.vault, h.log.mock.calls, h.publish.mock.calls]);
  expect(h.seeds.some(seed => visible.includes(seed)), 'Agent private material escaped custody').toBe(false);
  if (!h.bootstrapTransport) expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetSealingCache();
});

describe('business agent instance registry', () => {
  it('signs chat payloads with the real sealed agent key, never the node key', async () => {
    const { instance } = await created();
    const payload = canonicalize({
      conversationDid: 'did:imajin:dm:example', fromDid: instance.agentDid,
      content: { type: 'text', text: 'custodied agent message' }, createdAt: new Date().toISOString(),
    });
    const signature = await signCustodiedAgentMessage(instance.agentDid, payload);
    const [agent] = await database.select().from(identities).where(eq(identities.id, instance.agentDid));
    expect(crypto.verifySync(signature, payload, agent.publicKey)).toBe(true);
    expect(crypto.verifySync(signature, payload, nodeKeys.publicKey)).toBe(false);
    expect(await database.select().from(identityMembers)).toHaveLength(0);
  });

  it.each(['revoked-grant', 'wrong-purpose', 'destroyed'])('refuses chat signing after %s', async failure => {
    const { instance } = await created();
    if (failure === 'revoked-grant') await database.update(vaultDelegationGrants).set({ status: 'revoked' });
    if (failure === 'wrong-purpose') await database.update(vaultDelegationGrants).set({ purpose: 'unrelated' });
    if (failure === 'destroyed') await change(instance.instanceId, 'destroy');
    await expect(signCustodiedAgentMessage(instance.agentDid, 'message')).rejects.toThrow('Agent custody unavailable');
  });

  it('gives current members an event-backed overview with all-time owner-and-agent scoped spend', async () => {
    const { instance } = await created();
    await change(instance.instanceId, 'start');
    await database.insert(identityMembers).values({ identityDid: ORG, memberDid: HUMAN, role: 'member' });
    const usage = { principalDid: ORG, agentDid: instance.agentDid, provider: 'local', model: 'test', resource: 'model:local/test' };
    await database.insert(usageIncurred).values([
      { ...usage, id: 'meter-one', costUsd: '1.25', createdAt: new Date('2020-01-01') },
      { ...usage, id: 'meter-two', costUsd: '2.5' },
      { ...usage, id: 'meter-unpriced', costUsd: null },
      { ...usage, id: 'foreign-owner', principalDid: OTHER, costUsd: '999' },
      { ...usage, id: 'foreign-agent', agentDid: 'different-agent', costUsd: '888' },
    ]);
    h.auth = { identity: { id: HUMAN, subtype: 'human', actingAs: ORG, actingAsRole: 'member' } };
    const read = () => overview(new Request(`https://kernel.test/auth/api/agents/instances/overview?orgDid=${ORG}`));
    const result = await json(await read());
    expect(result).toMatchObject({ ownerDid: ORG, canManage: false, currency: 'USD', instances: [{
      template: input.template, target: input.target, state: 'started', spend: { usd: 3.75, unpriced: 1 },
    }] });
    for (const action of ['start', 'stop', 'destroy']) await change(instance.instanceId, action, 403);
    expect((await create(request())).status).toBe(403);
    h.auth = { identity: { id: HUMAN, subtype: 'human' } };
    expect(await json(await read())).toMatchObject({ canManage: false });
    await database.update(identityMembers).set({ removedAt: new Date() });
    expect((await read()).status).toBe(403);
  });
  it.each(['owner', 'admin'])('enables lifecycle controls only for live auth-enabled %s membership', async role => {
    await created();
    await database.insert(identityMembers).values({ identityDid: ORG, memberDid: HUMAN, role });
    const read = () => overview(request(undefined, 'GET'));
    expect(await json(await read())).toMatchObject({ canManage: true });
    await database.update(identityMembers).set({ allowedServices: ['chat'] });
    expect(await json(await read())).toMatchObject({ canManage: false });
    await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, HUMAN));
    expect((await read()).status).toBe(403);
  });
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
    expect((await controllersOf(instance.agentDid))?.controllers.has(ORG)).toBe(false);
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
    expect((await controllersOf(instance.agentDid))?.controllers.size).toBe(0);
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
    expect((await detail(request(undefined, 'GET'), context(instance.instanceId))).status).toBe(403);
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

describe('owner-box claim ceremony', () => {
  const box = () => deriveXKeypairFromEd25519(crypto.generateKeypair().privateKey, 'owner-box-test');
  const post = (body: unknown, path = '/auth/api/agents/box-claims') => new Request(`https://kernel.test${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': randomBytes(16).toString('hex') },
    body: JSON.stringify(body),
  });
  async function fixture(overrides = {}, recipientKeys?: ReturnType<typeof generateKeypair>) {
    const { instance } = await created(overrides);
    await database.update(identities).set({ publicKey: humanKeys.publicKey }).where(eq(identities.id, HUMAN));
    await database.insert(identityMembers).values({ identityDid: ORG, memberDid: HUMAN, role: 'owner', addedBy: HUMAN });
    const keys = box();
    const recipient = recipientKeys ? recipientInput(instance.instanceId, keys.publicKey, recipientKeys) : undefined;
    const response = await issueClaim(post({ instanceId: instance.instanceId, boxPublicKey: keys.publicKey, recipient }));
    expect(response.status).toBe(201);
    const claim = await json(response);
    return { instance, keys, claim };
  }
  function recipientInput(instanceId: string, boxPublicKey: string, signer: ReturnType<typeof generateKeypair>) {
    const did = didFromPublicKey(signer.publicKey);
    return { did, publicKey: signer.publicKey,
      proof: crypto.signSync(boxRecipientContent(instanceId, boxPublicKey, did, signer.publicKey), signer.privateKey) };
  }
  function revocation(instanceId: string, claimId: string, patch = {}) {
    const decidedAt = new Date().toISOString();
    return { claimId, decidedAt, operatorSignature: {
      alg: 'ed25519', keyId: humanKeys.publicKey,
      sig: crypto.signSync(countersignedMessage({
        contentHash: boxClaimRevokeContent(instanceId, claimId, ORG), decision: 'approve', decidedAt,
      }), humanKeys.privateKey),
    }, ...patch };
  }
  async function recipientFixture(consume = true) {
    const signer = generateKeypair();
    const f = await fixture({}, signer);
    const id = f.instance.instanceId;
    expect((await approveClaim(post(approval(id, f.claim.code)), context(id))).status).toBe(200);
    if (consume) expect((await exchangeClaim(post(exchangeBody(id, f.claim)))).status).toBe(200);
    return { ...f, signer, did: didFromPublicKey(signer.publicKey) };
  }
  function authRequest(body: unknown) {
    return new NextRequest('https://kernel.test/auth/api', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  async function recipientGrant(did: string, ownerDid = ORG, extra = {}) {
    const secret = randomBytes(32).toString('hex');
    h.seeds.push(secret);
    const sealed = await sealAndGrantStaticSecret(`vault-imported-key:box_${randomBytes(8).toString('hex')}`, secret, {
      principalDid: ownerDid, granteeDid: did, purpose: 'box-fixture', expiresAt: new Date(Date.now() + 60_000), ...extra,
    });
    return { id: sealed.grantId!, secret };
  }
  const grantContext = (grantId: string) => ({ params: Promise.resolve({ grantId }) });

  it('consumes a CI claim with only a public recipient receipt, never an agent signer', async () => {
    const signer = generateKeypair();
    const f = await fixture({ harness: 'github-actions' }, signer);
    const id = f.instance.instanceId;
    expect((await approveClaim(post(approval(id, f.claim.code)), context(id))).status).toBe(200);
    const seal = vi.spyOn(await import('@/src/lib/vault/agent-key-delivery'), 'sealAgentKeyToBox');
    const response = await exchangeClaim(post(exchangeBody(id, f.claim)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ instanceId: id, recipientDid: didFromPublicKey(signer.publicKey) });
    expect(seal).not.toHaveBeenCalled();
    seal.mockRestore();
    expect(await requireBoxRecipient(didFromPublicKey(signer.publicKey), ORG)).toMatchObject({ instanceId: id, ownerDid: ORG });
    expect((await exchangeClaim(post(exchangeBody(id, f.claim)))).status).toBe(410);
  });
  it('refuses CI claim issuance without the box’s own signing recipient', async () => {
    const { instance } = await created({ harness: 'github-actions' });
    expect((await issueClaim(post({ instanceId: instance.instanceId, boxPublicKey: box().publicKey }))).status).toBe(400);
  });

  it('registers only the locally generated public identity at owner signing, then authenticates and fetches as the box', async () => {
    const signer = generateKeypair();
    const { instance, claim } = await fixture({}, signer);
    const did = didFromPublicKey(signer.publicKey);
    expect(claim.recipientDid).toBe(did);
    expect((await challengeRoute(authRequest({ id: did }))).status).toBe(404);
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(200);
    expect((await challengeRoute(authRequest({ id: did }))).status).toBe(403);
    const [identity] = await database.select().from(identities).where(eq(identities.id, did));
    expect(identity).toMatchObject({ scope: 'actor', subtype: 'box', publicKey: signer.publicKey,
      metadata: { instanceId: instance.instanceId, serviceOf: [ORG] }, handle: null, name: null });
    expect(await database.select().from(identityMembers).where(eq(identityMembers.memberDid, did))).toEqual([]);
    expect((await exchangeClaim(post(exchangeBody(instance.instanceId, claim)))).status).toBe(200);
    expect(await requireBoxRecipient(did, ORG)).toMatchObject({ recipientDid: did, ownerDid: ORG, agentDid: instance.agentDid });
    await expect(requireVaultBoxRecipient(did, ORG)).resolves.toMatchObject({ recipientDid: did, ownerDid: ORG });
    const grant = await recipientGrant(did);
    h.bootstrapTransport = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const req = new NextRequest(url, init);
      if (url.endsWith('/api/challenge')) return challengeRoute(req);
      if (url.endsWith('/api/authenticate')) return authenticateRoute(req);
      const token = req.headers.get('authorization')?.slice(7);
      const validated = await validateRoute(authRequest({ token }));
      const result = await validated.json();
      h.auth = result.valid ? { identity: result.identity } : { error: 'Invalid token', status: 401 };
      if (url.includes('/delegation/grants?')) return grantsRoute(req);
      if (url.endsWith('/fetch')) return fetchRoute(req, grantContext(grant.id));
      if (url.endsWith('/ack')) return ackRoute(req, grantContext(grant.id));
      throw new Error('Unexpected in-memory route');
    }));
    const token = await authenticateBootstrapIdentity('https://kernel.test/auth', { did, privateKey: signer.privateKey });
    expect(await (await validateRoute(authRequest({ token }))).json()).toMatchObject({ valid: true, identity: { id: did, subtype: 'box' } });
    const loaded = await loadFromVault({ authServiceUrl: 'https://kernel.test/auth', identity: { did, privateKey: signer.privateKey },
      purpose: 'box-fixture', resolveGrantByPurpose: 'box-fixture', keys: [{ key: 'fixture', onMissing: 'fail' }] });
    const receivedFingerprint = createHash('sha256').update(loaded.values.fixture).digest('hex');
    expect(receivedFingerprint).toBe(createHash('sha256').update(grant.secret).digest('hex'));
    expect(loaded.acks.fixture).toBeDefined();
    loaded.acks.fixture.used('fixture-use');
    await vi.waitFor(async () => {
      const [row] = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.id, grant.id));
      expect(row.ackOutcome).toBe('used');
    });
    const issued = (await database.select().from(attestations)).find(row => row.type === 'instance.claim.issued')!;
    expect(issued.payload).toMatchObject({ recipient: { did, publicKey: signer.publicKey } });
    // Never record fetched values or bootstrap private keys in diagnostic arrays.
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(grant.secret);
  });

  it.each(['unclaimed', 'wrong-recipient', 'foreign-owner', 'expired', 'revoked-grant', 'destroyed', 'suspended'])(
    'refuses box vault access at the %s boundary', async mode => {
      const f = await recipientFixture(mode !== 'unclaimed');
      h.auth = { identity: { id: f.did, scope: 'actor', subtype: 'box' } };
      const grant = await recipientGrant(mode === 'wrong-recipient' ? f.instance.agentDid : f.did,
        mode === 'foreign-owner' ? OTHER : ORG);
      if (mode === 'expired') await database.update(vaultDelegationGrants).set({ expiresAt: new Date(0) }).where(eq(vaultDelegationGrants.id, grant.id));
      if (mode === 'revoked-grant') await database.update(vaultDelegationGrants).set({ status: 'revoked' }).where(eq(vaultDelegationGrants.id, grant.id));
      if (mode === 'destroyed') await change(f.instance.instanceId, 'destroy', 403);
      if (mode === 'destroyed') {
        h.auth = { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'owner' } };
        await change(f.instance.instanceId, 'destroy');
        h.auth = { identity: { id: f.did, scope: 'actor', subtype: 'box' } };
      }
      if (mode === 'suspended') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, f.did));
      const response = await fetchRoute(post({}), grantContext(grant.id));
      expect(response.status).toBe(mode === 'wrong-recipient' ? 404 : 403);
      expect(await response.text()).not.toContain(grant.secret);
      if (mode === 'foreign-owner') {
        await expect(requireVaultBoxRecipient(f.did, OTHER)).rejects.toThrow();
        expect(await (await grantsRoute(new Request('https://kernel.test/api/vault/delegation/grants'))).json()).toEqual({ grants: [] });
      }
    });

  it('revokes a consumed claim with owner proof, retaining every row and invalidating existing bootstrap tokens', async () => {
    const f = await recipientFixture();
    const challenge = await (await challengeRoute(authRequest({ id: f.did }))).json();
    const body = { id: f.did, challengeId: challenge.challengeId, signature: crypto.signSync(challenge.challenge, f.signer.privateKey) };
    const authenticated = await authenticateRoute(authRequest(body));
    expect(authenticated.status).toBe(200);
    const { token } = await authenticated.json();
    const before = await database.select().from(attestations);
    const revoke = () => revokeClaim(post(revocation(f.instance.instanceId, f.claim.claimId)), context(f.instance.instanceId));
    expect((await revoke()).status).toBe(200);
    expect((await revoke()).status).toBe(200);
    const after = await database.select().from(attestations);
    expect(after).toHaveLength(before.length + 1);
    for (const row of before) expect(after).toContainEqual(row);
    const row = after.find(row => row.type === 'instance.claim.revoked')!;
    expect(crypto.verifySync(row.signature, canonicalize({
      subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
      context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
    }), nodeKeys.publicKey)).toBe(true);
    expect(await boxClaimState(f.instance.instanceId, ORG, f.instance.agentDid)).toBe('unclaimed');
    expect((await challengeRoute(authRequest({ id: f.did }))).status).toBe(403);
    expect((await authenticateRoute(authRequest(body))).status).toBe(403);
    expect(await (await validateRoute(authRequest({ token }))).json()).toMatchObject({ valid: false });
    await expect(requireBoxRecipient(f.did)).rejects.toMatchObject({ status: 403 });
    await expect(requireVaultBoxRecipient(f.did, ORG)).rejects.toMatchObject({ status: 403 });
    h.auth = { identity: { id: f.did, subtype: 'box' } };
    const grant = await recipientGrant(f.did);
    expect((await fetchRoute(post({}), grantContext(grant.id))).status).toBe(403);
    expect(ceremonyAttestationRejection('instance.claim.revoked')).toContain('instance ceremony');
  });

  it('revocation before exchange prevents consumption and reissuance', async () => {
    const f = await recipientFixture(false);
    expect((await revokeClaim(post(revocation(f.instance.instanceId, f.claim.claimId)), context(f.instance.instanceId))).status).toBe(200);
    expect((await exchangeClaim(post(exchangeBody(f.instance.instanceId, f.claim)))).status).toBe(403);
    expect((await issueClaim(post({ instanceId: f.instance.instanceId, boxPublicKey: f.keys.publicKey }))).status).toBe(403);
    expect((await approveClaim(post(approval(f.instance.instanceId, f.claim.code)), context(f.instance.instanceId))).status).toBe(403);
  });

  it.each(['personal', 'foreign', 'admin', 'removed', 'restricted', 'agent'])('refuses %s context for recipient approval and revocation', async mode => {
    const signer = generateKeypair();
    const f = await fixture({}, signer);
    if (mode === 'personal') h.auth = { identity: { id: HUMAN, subtype: 'human' } };
    if (mode === 'foreign') h.auth = { identity: { id: HUMAN, actingAs: OTHER, actingAsRole: 'owner' } };
    if (mode === 'admin') await database.update(identityMembers).set({ role: 'admin' });
    if (mode === 'removed') await database.update(identityMembers).set({ removedAt: new Date() });
    if (mode === 'restricted') await database.update(identityMembers).set({ allowedServices: ['vault'] });
    if (mode === 'agent') h.auth = { identity: { id: f.instance.agentDid, subtype: 'agent', actingFor: ORG } };
    const expected = ['personal', 'foreign'].includes(mode) ? 404 : 403;
    expect((await approveClaim(post(approval(f.instance.instanceId, f.claim.code)), context(f.instance.instanceId))).status).toBe(expected);
    expect((await revokeClaim(post(revocation(f.instance.instanceId, f.claim.claimId)), context(f.instance.instanceId))).status).toBe(expected);
    expect(await database.select().from(identities).where(eq(identities.id, didFromPublicKey(signer.publicKey)))).toEqual([]);
  });

  it.each(['did', 'malformed-did', 'publicKey', 'proof', 'malformed-proof', 'foreign-instance', 'foreign-delivery', 'extra', 'null'])('refuses invalid recipient %s without registration', async mode => {
    const f = await fixture();
    const signer = generateKeypair();
    const recipient = recipientInput(f.instance.instanceId, f.keys.publicKey, signer);
    if (mode === 'did') recipient.did = didFromPublicKey(generateKeypair().publicKey);
    if (mode === 'malformed-did') recipient.did = 'did:foreign:invalid';
    if (mode === 'publicKey') recipient.publicKey = 'invalid';
    if (mode === 'proof') recipient.proof = '0'.repeat(128);
    if (mode === 'malformed-proof') recipient.proof = 'invalid';
    if (mode === 'foreign-instance') recipient.proof = recipientInput('inst_foreign', f.keys.publicKey, signer).proof;
    if (mode === 'foreign-delivery') recipient.proof = recipientInput(f.instance.instanceId, box().publicKey, signer).proof;
    const input = mode === 'extra' ? { ...recipient, privateKey: 'forbidden' } : recipient;
    const response = await issueClaim(post({ instanceId: f.instance.instanceId, boxPublicKey: f.keys.publicKey,
      recipient: mode === 'null' ? null : input }));
    expect(response.status).toBe(['extra', 'publicKey', 'null', 'malformed-did', 'malformed-proof'].includes(mode) ? 400 : 403);
  });

  it.each(['did', 'publicKey', 'proof'])('requires recipient field %s', async field => {
    const f = await fixture();
    const recipient: Record<string, unknown> = recipientInput(f.instance.instanceId, f.keys.publicKey, generateKeypair());
    delete recipient[field];
    expect((await issueClaim(post({ instanceId: f.instance.instanceId, boxPublicKey: f.keys.publicKey, recipient }))).status).toBe(400);
  });

  it.each([
    { claimId: 'invalid' }, { decidedAt: 'invalid' }, { decidedAt: '2000-01-01T00:00:00.000Z' },
    { decidedAt: '2000-99-99T00:00:00.000Z' }, { operatorSignature: undefined }, { operatorSignature: {} }, { extra: true },
  ])('refuses malformed withdrawal without adding history: %j', async patch => {
    const f = await recipientFixture();
    const before = await database.select().from(attestations);
    expect((await revokeClaim(post(revocation(f.instance.instanceId, f.claim.claimId, patch)), context(f.instance.instanceId))).status).toBe(400);
    expect(await database.select().from(attestations)).toEqual(before);
  });

  it('requires a valid withdrawal signature and an approved claim', async () => {
    const f = await recipientFixture();
    const signed = revocation(f.instance.instanceId, f.claim.claimId);
    expect((await revokeClaim(post({ ...signed, operatorSignature: { ...signed.operatorSignature,
      sig: '0'.repeat(128) } }), context(f.instance.instanceId))).status).toBe(403);
    const claimId = `bclaim_${randomBytes(16).toString('hex')}`;
    expect((await revokeClaim(post(revocation(f.instance.instanceId, claimId)), context(f.instance.instanceId))).status).toBe(404);
  });

  it('rolls recipient registration back when approval history cannot be signed', async () => {
    const signer = generateKeypair();
    const f = await fixture({}, signer);
    vi.spyOn(await import('../emit-mechanical-attestation'), 'prepareMechanicalAttestation').mockRejectedValueOnce(new Error('Unavailable'));
    expect((await approveClaim(post(approval(f.instance.instanceId, f.claim.code)), context(f.instance.instanceId))).status).toBe(503);
    expect(await database.select().from(identities).where(eq(identities.id, didFromPublicKey(signer.publicKey)))).toEqual([]);
  });

  it.each(['actingAs', 'actingFor'])('refuses a box %s selector on enumeration and fetch', async selector => {
    const f = await recipientFixture();
    h.auth = { identity: { id: f.did, subtype: 'box', [selector]: ORG } };
    const grant = await recipientGrant(f.did);
    expect((await grantsRoute(new Request('https://kernel.test/api/vault/delegation/grants'))).status).toBe(403);
    expect((await fetchRoute(post({}), grantContext(grant.id))).status).toBe(403);
  });

  it('consumes a bootstrap challenge only once under concurrent valid authentication', async () => {
    const f = await recipientFixture();
    const proof = await (await challengeRoute(authRequest({ id: f.did }))).json();
    const body = { id: f.did, challengeId: proof.challengeId, signature: crypto.signSync(proof.challenge, f.signer.privateKey) };
    const results = await Promise.all([1, 2].map(() => authenticateRoute(authRequest(body))));
    expect(results.map(response => response.status).sort()).toEqual([200, 400]);
    expect(await database.select().from(tokens).where(eq(tokens.identityId, f.did))).toHaveLength(1);
  });

  it('refuses an existing recipient identity, rolling back approval rather than taking over its key', async () => {
    const signer = generateKeypair();
    const f = await fixture({}, signer);
    const did = didFromPublicKey(signer.publicKey);
    await database.insert(identities).values({ id: did, publicKey: signer.publicKey, scope: 'actor', subtype: 'human' });
    expect((await approveClaim(post(approval(f.instance.instanceId, f.claim.code)), context(f.instance.instanceId))).status).toBe(409);
    expect((await database.select().from(attestations)).some(row => row.type === 'instance.claim.approved')).toBe(false);
  });

  it('refuses invalid bootstrap signatures, replay, expired challenges and recipient history tampering', async () => {
    const f = await recipientFixture();
    const proof = await (await challengeRoute(authRequest({ id: f.did }))).json();
    const body = { id: f.did, challengeId: proof.challengeId, signature: crypto.signSync(proof.challenge, f.signer.privateKey) };
    expect((await authenticateRoute(authRequest({ ...body, signature: crypto.signSync(proof.challenge, humanKeys.privateKey) }))).status).toBe(401);
    expect((await authenticateRoute(authRequest(body))).status).toBe(200);
    expect((await authenticateRoute(authRequest(body))).status).toBe(400);
    const expired = await (await challengeRoute(authRequest({ id: f.did }))).json();
    await database.update(challenges).set({ expiresAt: new Date(0) });
    expect((await authenticateRoute(authRequest({ id: f.did, challengeId: expired.challengeId,
      signature: crypto.signSync(expired.challenge, f.signer.privateKey) }))).status).toBe(400);
    const [approval] = (await database.select().from(attestations)).filter(row => row.type === 'instance.claim.approved');
    await database.update(attestations).set({ signature: 'invalid' }).where(eq(attestations.id, approval.id));
    expect((await challengeRoute(authRequest({ id: f.did }))).status).toBe(403);
  });
  function approval(instanceId: string, code: string, patch = {}) {
    const decidedAt = new Date(Date.now()).toISOString();
    return { code, decidedAt, operatorSignature: {
      alg: 'ed25519', keyId: humanKeys.publicKey,
      sig: crypto.signSync(countersignedMessage({
        contentHash: boxClaimContent(instanceId, code, ORG), decision: 'approve', decidedAt,
      }), humanKeys.privateKey),
    }, ...patch };
  }
  function exchangeBody(instanceId: string, claim: Record<string, unknown>) {
    return { instanceId, claimId: claim.claimId, exchangeToken: claim.exchangeToken };
  }

  function tailnetInput() {
    // Synthetic random enrollment-shaped fixture, never a working provider credential.
    return { tailnet: 'fixture.example', tag: 'tag:fixture-box',
      authKey: `tskey-auth-${randomBytes(24).toString('hex')}`, tagged: true, preauthorized: true };
  }
  it('seals only for the acting owner, binds the version to approval and delivers only box ciphertext once', async () => {
    const { instance, keys, claim } = await fixture();
    const input = tailnetInput();
    h.seeds.push(input.authKey);
    const response = await sealTailnet(request(input), context(instance.instanceId));
    expect(response.status).toBe(201);
    const config = await json(response);
    expect(config).toMatchObject({ ownerDid: ORG, instanceId: instance.instanceId, sealed: true });
    const grant = (await database.select().from(vaultDelegationGrants)).find(row => row.field.includes(config.configId))!;
    expect(isPrivateCustodyField(grant.field)).toBe(true);
    await expect(loadAndUnsealByGrantee(grant.field, grant.grantedTo)).rejects.toThrow('in-process purpose grant');
    expect((await fetchGrantSecret({ grantId: grant.id, granteeDid: grant.grantedTo })).status).not.toBe('ok');
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(200);
    expect((await sealTailnet(request(tailnetInput()), context(instance.instanceId))).status).toBe(409);
    const delivery = await json(await exchangeClaim(post(exchangeBody(instance.instanceId, claim))));
    const packet = delivery.tailnet;
    const key = unwrapFieldKey(packet.wrappedKey, packet.senderPublicKey, keys.privateKey);
    expect(JSON.parse(unsealSecret(packet.sealed, key))).toMatchObject({
      configId: config.configId, ownerDid: ORG, instanceId: instance.instanceId,
      authKey: input.authKey, tag: input.tag, tailnet: input.tailnet,
    });
    expect(() => unwrapFieldKey(packet.wrappedKey, packet.senderPublicKey, box().privateKey)).toThrow();
    expect((await exchangeClaim(post(exchangeBody(instance.instanceId, claim)))).status).toBe(410);
    const approvalRow = (await database.select().from(attestations)).find(row => row.type === 'instance.claim.approved')!;
    expect(approvalRow.payload).toMatchObject({ tailnetConfigId: config.configId });
  });
  it('preserves old sealed versions without exporting them and refuses personal/foreign/non-owner contexts', async () => {
    const { instance } = await fixture();
    const first = await json(await sealTailnet(request(tailnetInput()), context(instance.instanceId)));
    const second = await json(await sealTailnet(request(tailnetInput()), context(instance.instanceId)));
    expect(second.generation).toBe(first.generation + 1);
    expect(second.configId).not.toBe(first.configId);
    h.auth = { identity: { id: HUMAN, subtype: 'human' } };
    expect((await sealTailnet(request(tailnetInput()), context(instance.instanceId))).status).toBe(404);
    h.auth = { identity: { id: HUMAN, actingAs: OTHER, actingAsRole: 'owner' } };
    expect((await sealTailnet(request(tailnetInput()), context(instance.instanceId))).status).toBe(404);
    h.auth = { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'owner' } };
    await database.update(identityMembers).set({ role: 'admin' });
    expect((await sealTailnet(request(tailnetInput()), context(instance.instanceId))).status).toBe(403);
  });
  it.each([
    { tailnet: '' }, { tailnet: 'https://untrusted.test/path' }, { tag: 'tag:*' }, { tag: 'bad' },
    { authKey: 'not-an-enrollment-key' }, { tagged: false }, { preauthorized: false }, { extra: true },
  ])('refuses invalid tailnet input without reflecting secret input %j', async patch => {
    expect(() => parseTailnetSettings({ ...tailnetInput(), ...patch })).toThrow();
  });
  it('rolls claim consumption back when tailnet custody is unavailable', async () => {
    const { instance, claim } = await fixture();
    const config = await json(await sealTailnet(request(tailnetInput()), context(instance.instanceId)));
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(200);
    const grant = (await database.select().from(vaultDelegationGrants)).find(row => row.field.includes(config.configId))!;
    await database.update(vaultDelegationGrants).set({ status: 'revoked' }).where(eq(vaultDelegationGrants.id, grant.id));
    expect((await exchangeClaim(post(exchangeBody(instance.instanceId, claim)))).status).toBe(503);
    expect((await database.select().from(attestations)).some(row => row.type === 'instance.claim.consumed')).toBe(false);
  });

  async function tailnetFixture() {
    const f = await fixture();
    const config = await json(await sealTailnet(request(tailnetInput()), context(f.instance.instanceId)));
    expect((await approveClaim(post(approval(f.instance.instanceId, f.claim.code)), context(f.instance.instanceId))).status).toBe(200);
    expect((await exchangeClaim(post(exchangeBody(f.instance.instanceId, f.claim)))).status).toBe(200);
    return { ...f, config };
  }
  function observation(instanceId: string, configId: string, patch: Record<string, unknown> = {}, seed = h.seeds[0]) {
    const input = { instanceId, configId, status: 'ok', joined: true, tagApplied: true, tailnet: 'fixture.example',
      ips: ['100.100.1.2'], dnsName: 'box.fixture.ts.net.', sshdListening: true,
      at: new Date(Date.now()).toISOString(), nonce: randomBytes(16).toString('hex'), ...patch };
    return { ...input, signature: crypto.signSync(tailnetMessage(input), seed) };
  }
  it('retains signed observations but never infers inbound reachability; owner confirmation expires and failures reset it', async () => {
    const { instance, config } = await tailnetFixture();
    const id = instance.instanceId;
    const body = observation(id, config.configId);
    expect((await reportTailnet(post(body), context(id))).status).toBe(200);
    expect((await reportTailnet(post(body), context(id))).status).toBe(200);
    const read = () => readTailnet(request(undefined, 'GET'), context(id));
    const before = await json(await read());
    expect(before.declaration).toEqual(tailnetReadinessDeclaration());
    const card = await json(await detail(request(undefined, 'GET'), context(id)));
    expect(card.tailnetReadiness).toEqual(before);
    expect(card.installEvents).toEqual([]); // Provider metadata is not a synthetic successful template step.
    expect(before.check).toMatchObject({ status: 'pending', verification: 'owner-confirmed', locallyReady: true,
      fix: { who: 'owner', href: 'https://login.tailscale.com/admin/acls' } });
    expect(JSON.parse(before.check.fix.snippet)).toEqual({
      tagOwners: { [config.tag]: ['autogroup:admin'] },
      grants: [{ src: ['autogroup:member'], dst: [config.tag], ip: ['tcp:22'] }],
    });
    expect(crypto.verifySync(before.observation.payload.signature, tailnetMessage(before.observation.payload),
      crypto.getPublicKey(h.seeds[0]))).toBe(true);
    const confirm = () => confirmTailnet(request({ observationId: before.check.observationId }), context(id));
    expect((await confirm()).status).toBe(200);
    expect((await json(await read())).check.status).toBe('passed');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 151_000);
    expect((await json(await read())).check.status).toBe('pending');
    expect((await confirm()).status).toBe(409);
    vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60_000);
    expect((await reportTailnet(post(observation(id, config.configId)), context(id))).status).toBe(200);
    const expired = await json(await read());
    expect(expired.check.locallyReady).toBe(true);
    expect(expired.check.status).toBe('pending');
    expect((await confirmTailnet(request({ observationId: expired.check.observationId }), context(id))).status).toBe(200);
    vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60_000 + 1);
    const failed = observation(id, config.configId, { status: 'failed', joined: false, tagApplied: false,
      tailnet: null, ips: [], dnsName: null, sshdListening: false });
    expect((await reportTailnet(post(failed), context(id))).status).toBe(200);
    expect((await json(await read())).check).toMatchObject({ status: 'pending', locallyReady: false });
    vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60_000 + 2);
    expect((await reportTailnet(post(observation(id, config.configId)), context(id))).status).toBe(200);
    expect((await json(await read())).check).toMatchObject({ status: 'pending', locallyReady: true });
  });
  it('refuses foreign, forged, stale and conflicting observation proofs; refuses personal and removed-owner confirmations', async () => {
    const { instance, config } = await tailnetFixture();
    const id = instance.instanceId;
    const send = (body: unknown) => reportTailnet(post(body), context(id));
    expect((await send(observation('inst_foreign', config.configId))).status).toBe(403);
    expect((await send(observation(id, `tnet_${'a'.repeat(32)}`))).status).toBe(409);
    expect((await send(observation(id, config.configId, {}, generateKeypair().privateKey))).status).toBe(403);
    expect((await send(observation(id, config.configId, { tailnet: 'foreign.example' }))).status).toBe(409);
    expect((await send(observation(id, config.configId, { at: '2000-01-01T00:00:00.000Z' }))).status).toBe(400);
    const body = observation(id, config.configId);
    expect((await send(body)).status).toBe(200);
    expect((await send(observation(id, config.configId, { nonce: body.nonce, sshdListening: false }))).status).toBe(409);
    const confirmation = { observationId: `tnobs_${body.nonce}` };
    h.auth = { identity: { id: HUMAN, subtype: 'human' } };
    expect((await confirmTailnet(request(confirmation), context(id))).status).toBe(404);
    expect((await readTailnet(request(undefined, 'GET'), context(id))).status).toBe(403);
    h.auth = { identity: { id: HUMAN, actingAs: OTHER, actingAsRole: 'owner' } };
    expect((await confirmTailnet(request(confirmation), context(id))).status).toBe(404);
    h.auth = { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'owner' } };
    await database.update(identityMembers).set({ removedAt: new Date() });
    expect((await confirmTailnet(request(confirmation), context(id))).status).toBe(403);
    await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, instance.agentDid));
    expect((await send(observation(id, config.configId))).status).toBe(403);
  });
  it.each([
    { instanceId: 'bad' }, { configId: 'bad' }, { nonce: 'bad' }, { signature: 'bad' }, { at: 'bad' },
    { status: 'unknown' }, { joined: 'yes' }, { tagApplied: null }, { sshdListening: 1 },
    { tailnet: 'bad/path' }, { dnsName: '<script>' }, { ips: 'bad' }, { ips: ['not-an-ip'] },
    { ips: ['1.1.1.1'] }, { ips: ['100.1.1.1'] }, { ips: Array(9).fill('100.100.1.2') }, { ips: [] },
    { joined: false }, { tagApplied: false }, { tailnet: null }, { extra: true },
  ])('rejects each observation validation boundary %j', patch => {
    expect(() => parseTailnetObservation({
      ...observation('inst_validation', `tnet_${'a'.repeat(32)}`, {}, nodeKeys.privateKey), ...patch,
    })).toThrow();
  });

  const pinned = `example-org/fictional-jin@${'a'.repeat(40)}:templates/sample-jin`;
  async function installFixture() {
    const f = await fixture({ template: pinned });
    expect((await approveClaim(post(approval(f.instance.instanceId, f.claim.code)), context(f.instance.instanceId))).status).toBe(200);
    expect((await exchangeClaim(post(exchangeBody(f.instance.instanceId, f.claim)))).status).toBe(200);
    return f;
  }
  function installProof(id: string, patch: Record<string, unknown> = {}, seed = h.seeds[0]) {
    const input = { instanceId: id, template: pinned, requestId: 'initial', runId: 'a'.repeat(32),
      step: 'fetch', status: 'started', at: new Date().toISOString(), nonce: randomBytes(16).toString('hex'), ...patch };
    return { ...input, signature: crypto.signSync(installMessage(input), seed) };
  }
  const installReport = (id: string, body: unknown) => reportInstall(post(body), context(id));

  it('rejects unsigned, forged, malformed and conflicting access payloads without accepting local SSH as ingress proof', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    const send = (body: unknown) => installReport(id, body);
    const proof = installProof(id, { step: 'tailnet-join', status: 'failed',
      observation: { code: 'Tailnet readiness unavailable' } });
    expect((await send({ ...proof, signature: undefined })).status).toBe(400);
    expect((await send({ ...proof, signature: '0'.repeat(128) })).status).toBe(403);
    const old = installProof(id, { step: 'tailnet-join', status: 'failed' });
    expect((await send({ ...old, observation: proof.observation })).status).toBe(403);
    for (const patch of [
      { observation: { code: 'private diagnostics' } }, { observation: null },
      { observation: { code: 'Tailnet readiness unavailable', authKey: 'forbidden' } },
      { step: 'fetch', status: 'ok', steps: fictionalSteps, observation: {} },
    ]) expect((await send({ ...proof, ...patch })).status).toBe(400);
    expect((await send(installProof(id, { step: 'tailnet-join' }))).status).toBe(200);
    expect((await send(proof)).status).toBe(200);
    expect((await send(proof)).status).toBe(200);
    expect((await send(installProof(id, { step: 'tailnet-join', status: 'failed',
      observation: proof.observation }))).status).toBe(409);
    expect((await send(installProof(id, { step: 'fetch' }))).status).toBe(409);
    expect((await send(installProof(id, { step: 'ssh-reachable' }))).status).toBe(200);
    expect((await send(installProof(id, { step: 'ssh-reachable', status: 'ok',
      observation: { verification: 'owner-confirmed', reachable: true } }))).status).toBe(409);
    expect((await send(installProof(id, { step: 'ssh-reachable', status: 'failed',
      observation: { verification: 'owner-confirmed', reachable: false, rule: sshAccessRule('tag:foreign') } }))).status).toBe(409);
  });

  it('retains signed template declarations selecting tailnet readiness without turning their presence into access proof', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    expect((await installReport(id, installProof(id))).status).toBe(200);
    const declaration = tailnetReadinessDeclaration();
    const proof = installProof(id, { status: 'ok', steps: [declaration] });
    expect((await installReport(id, proof)).status).toBe(200);
    const result = await json(await detail(request(undefined, 'GET'), context(id)));
    expect(result.installEvents.at(-1).payload.steps).toEqual([declaration]);
    expect(result).not.toHaveProperty('tailnetReadiness'); // No sealed enrollment/provider means pending, not met.
    const tampered = { ...proof, steps: [{ ...declaration, who: 'kernel' }] };
    expect((await installReport(id, tampered)).status).toBe(400);
  });

  it('projects the registered card from real signed history under the acting business, never personal context', async () => {
    const f = await fixture({ template: pinned });
    const id = f.instance.instanceId;
    expect(await boxClaimState(id, ORG, f.instance.agentDid)).toBe('unclaimed');
    await approveClaim(post(approval(id, f.claim.code)), context(id));
    expect(await boxClaimState(id, ORG, f.instance.agentDid)).toBe('approved');
    await exchangeClaim(post(exchangeBody(id, f.claim)));
    expect(await boxClaimState(id, ORG, f.instance.agentDid)).toBe('claimed');
    const steps = boxFixture().observations[1].payload.steps!;
    for (const patch of [{}, { status: 'ok', steps }, { step: 'render' }, { step: 'render', status: 'ok' },
      { step: 'plugin-health' }, { step: 'plugin-health', status: 'ok' }]) {
      expect((await installReport(id, installProof(id, patch))).status).toBe(200);
    }
    const response = await boxCards(request(undefined, 'GET'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const data = await json(response);
    expect(data.principalDid).toBe(ORG);
    expect(data.cards).toHaveLength(1);
    expect(data.cards[0].instance.ownerDid).toBe(ORG);
    expect(data.cards[0].rows.find((row: { id: string }) => row.id === 'template:plugin-health').status).toBe('Ready');
    expect(data.cards[0].rows.find((row: { id: string }) => row.id === 'box:access').status).toBe('Pending');
    expect(JSON.stringify(data)).not.toContain('codeHash');
    expect(JSON.stringify(data)).not.toContain('tokenHash');
    await requestInstall(ORG, HUMAN, id, {});
    const next = await json(await boxCards(request(undefined, 'GET')));
    expect(next.cards[0].rows.some((row: { id: string }) => row.id === 'template:plugin-health')).toBe(false);
    h.auth = { identity: { id: HUMAN, subtype: 'human', scope: 'actor' } };
    expect((await boxCards(request(undefined, 'GET'))).status).toBe(403);
    h.auth = { identity: { id: HUMAN, actingAs: OTHER, actingAsRole: 'owner', subtype: 'human' } };
    expect((await json(await boxCards(request(undefined, 'GET')))).cards).toEqual([]);
  });

  it.each(['anonymous', 'member', 'agent'])('refuses %s card discovery', async mode => {
    await installFixture();
    if (mode === 'anonymous') h.auth = { error: 'Not authenticated', status: 401 };
    if (mode === 'member') h.auth = { identity: { id: HUMAN, subtype: 'human', actingAs: ORG, actingAsRole: 'member' } };
    if (mode === 'agent') h.auth = { identity: { id: HUMAN, subtype: 'agent', actingFor: ORG } };
    const response = await boxCards(request(undefined, 'GET'));
    expect(response.status).toBe(mode === 'anonymous' ? 401 : 403);
    expect(response.headers.get('cache-control')).toContain('no-store');
  });

  it('refuses tampered receipts and foreign claims instead of exposing a ready card', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    await installReport(id, installProof(id));
    const [row] = (await database.select().from(attestations)).filter(item => item.type === 'instance.install.step');
    await database.update(attestations).set({ signature: 'invalid' }).where(eq(attestations.id, row.id));
    const response = await boxCards(request(undefined, 'GET'));
    expect(response.status).toBe(503);
    expect(await json(response)).toEqual({ error: 'Box cards unavailable' });
    await expect(boxClaimState(id, OTHER, instance.agentDid)).rejects.toThrow('Foreign claim history');
  });

  it.each(['box-proof', 'foreign-instance', 'foreign-subject', 'suspended'])('refuses %s card source data', async mode => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    await installReport(id, installProof(id));
    if (mode === 'suspended') {
      await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, instance.agentDid));
    } else {
      const [row] = (await database.select().from(attestations)).filter(item => item.type === 'instance.install.step');
      const payload = { ...row.payload } as Record<string, unknown>;
      if (mode === 'box-proof') payload.signature = '0'.repeat(128);
      if (mode === 'foreign-instance') payload.instanceId = 'inst_foreign';
      const { prepareMechanicalAttestation } = await import('../emit-mechanical-attestation');
      const signed = await prepareMechanicalAttestation({
        subjectDid: mode === 'foreign-subject' ? OTHER : instance.agentDid,
        type: row.type, contextType: row.contextType!, contextId: id, payload,
      }, row.id, { issuerDid: getNodeSigningIdentity().senderDid, privateKey: nodeKeys.privateKey });
      await database.update(attestations).set(signed).where(eq(attestations.id, row.id));
    }
    const response = await boxCards(request(undefined, 'GET'));
    expect(response.status).toBe(503);
    expect(await json(response)).toEqual({ error: 'Box cards unavailable' });
  });

  it('does not project container or non-OpenClaw instances and refuses non-human viewers', async () => {
    await created({ target: 'imajin-ml' });
    expect((await json(await boxCards(request(undefined, 'GET')))).cards).toEqual([]);
    await created({ handle: 'sample-nano-jin', harness: 'nanoclaw' });
    expect((await json(await boxCards(request(undefined, 'GET')))).cards).toEqual([]);
    await created({ handle: 'sample-openclaw-jin' });
    h.auth = { identity: { id: HUMAN, scope: 'actor', actingAs: ORG, actingAsRole: 'owner' } };
    expect((await boxCards(request(undefined, 'GET'))).status).toBe(403);
  });

  it('retains the full signed fictional declaration before any template steps, with authenticated owner-only reads', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    expect((await installReport(id, installProof(id))).status).toBe(200);
    const proof = installProof(id, { status: 'ok', steps: fictionalSteps });
    expect((await installReport(id, proof)).status).toBe(200);
    expect((await installReport(id, proof)).status).toBe(200);
    const response = await detail(request(undefined, 'GET'), context(id));
    expect(response.headers.get('cache-control')).toContain('no-store');
    const result = await json(response);
    expect(result.installEvents).toHaveLength(2);
    const declaration = result.installEvents.find((row: { payload: { steps?: unknown } }) => row.payload.steps);
    expect(declaration.payload).toEqual(proof);
    const [agent] = await database.select().from(identities).where(eq(identities.id, instance.agentDid));
    expect(crypto.verifySync(declaration.payload.signature, installMessage(declaration.payload), agent.publicKey)).toBe(true);
    expect(declaration.subjectDid).toBe(instance.agentDid);
    // The declaration is not a step outcome, grant or readiness claim.
    expect(result.instance.state).toBe('created');
    expect(JSON.stringify(result.installEvents)).not.toContain('"met"');
    h.auth = { identity: { id: HUMAN, subtype: 'human', scope: 'actor' } };
    expect((await detail(request(undefined, 'GET'), context(id))).status).toBe(404);
    h.auth = { identity: { id: HUMAN, actingAs: OTHER, actingAsRole: 'owner' } };
    expect((await detail(request(undefined, 'GET'), context(id))).status).toBe(404);
    h.auth = { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'member' } };
    expect((await detail(request(undefined, 'GET'), context(id))).status).toBe(403);
    h.auth = { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'admin' } };
    expect((await detail(request(undefined, 'GET'), context(id))).status).toBe(403);
    h.auth = { identity: { id: instance.agentDid, subtype: 'agent', actingFor: ORG } };
    expect((await detail(request(undefined, 'GET'), context(id))).status).toBe(403);
    h.auth = { error: 'Not authenticated', status: 401 };
    expect((await detail(request(undefined, 'GET'), context(id))).status).toBe(401);
  });

  it('rejects unsigned additions, tampered declarations and malformed metadata at the route boundary', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    expect((await installReport(id, installProof(id))).status).toBe(200);
    const proof = installProof(id, { status: 'ok', steps: fictionalSteps });
    const changed = structuredClone(proof) as typeof proof & { steps: typeof fictionalSteps };
    changed.steps[1].label = 'Altered';
    expect((await installReport(id, changed)).status).toBe(403);
    const oldProof = installProof(id, { status: 'ok' });
    expect((await installReport(id, { ...oldProof, steps: fictionalSteps })).status).toBe(403);
    for (const steps of [null, [], [{ name: 'sample', check: { kind: 'shell' } }]]) {
      // Deliberately no signing helper: malformed declaration must return 400,
      // rather than leak exception text or attempt a signature over invalid data.
      expect((await installReport(id, { ...proof, steps })).status).toBe(400);
    }
    expect((await installReport(id, installProof(id, { steps: fictionalSteps }))).status).toBe(400);
    expect((await installReport(id, installProof(id, { status: 'poll', steps: fictionalSteps }))).status).toBe(400);
    expect((await installReport(id, proof)).status).toBe(200);
    const conflict = installProof(id, { status: 'ok', steps: fictionalSteps.slice(0, 2), nonce: proof.nonce });
    expect((await installReport(id, conflict)).status).toBe(409);
    const result = await json(await detail(request(undefined, 'GET'), context(id)));
    expect(result.installEvents).toHaveLength(2);
  });

  it('requires every declared step before deployment and refuses undeclared observations', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    const report = async (patch: Record<string, unknown>, status = 200) =>
      expect((await installReport(id, installProof(id, patch))).status).toBe(status);
    await report({});
    await report({ status: 'ok', steps: fictionalSteps });
    await report({ step: 'render' });
    await report({ step: 'render', status: 'ok' });
    await report({ step: 'unknown' }, 409);
    await report({ step: 'health', status: 'ok', steps: fictionalSteps }, 400);
    for (const step of fictionalSteps) {
      await report({ step: 'install', status: 'deployed' }, 409);
      await report({ step: step.name });
      await report({ step: step.name, status: 'ok' });
    }
    await report({ step: 'install', status: 'deployed' }, 409);
    await report({ step: 'ssh-keys' });
    await report({ step: 'ssh-keys', status: 'ok' });
    await report({ step: 'install', status: 'deployed' });
  });

  it('binds a run ID to its request even when a redeploy keeps the same template', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    expect((await installReport(id, installProof(id))).status).toBe(200);
    const { requestId } = await requestInstall(ORG, HUMAN, id, {});
    expect((await installReport(id, installProof(id, { requestId, status: 'ok', steps: fictionalSteps }))).status).toBe(409);
    expect((await installReport(id, installProof(id, { requestId, runId: 'b'.repeat(32) }))).status).toBe(200);
  });

  it('retains agent-signed step events on the instance, acknowledges exact retries and renders the business envelope', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    const poll = await installReport(id, installProof(id, { status: 'poll', step: 'install', template: '' }));
    expect(poll.status).toBe(200);
    const selected = await json(poll);
    expect(selected).toMatchObject({ instanceId: id, template: pinned, requestId: 'initial', ownerDid: ORG, agentDid: instance.agentDid });
    const config = selected.files.find((file: { relativePath: string }) => file.relativePath === 'openclaw/openclaw.json');
    expect(JSON.parse(config.content).plugins.entries.imajin.config.agents.main.actAs).toBe(ORG);
    const first = installProof(id);
    await boxInstall(id, first, 'https://kernel.test');
    expect((await installReport(id, first)).status).toBe(200);
    expect((await installReport(id, first)).status).toBe(200);
    for (const [step, status] of [['fetch', 'ok'], ['render', 'started'], ['render', 'ok'],
      ['ssh-keys', 'started'], ['ssh-keys', 'ok'],
      ['runtime', 'started'], ['runtime', 'ok'], ['install', 'deployed']]) {
      expect((await installReport(id, installProof(id, { step, status }))).status).toBe(200);
    }
    const result = await json(await detail(request(undefined, 'GET'), context(id)));
    expect(result.installEvents).toHaveLength(9);
    const [agent] = await database.select().from(identities).where(eq(identities.id, instance.agentDid));
    for (const row of result.installEvents) {
      expect(row.contextId).toBe(id);
      expect(crypto.verifySync(row.payload.signature, installMessage(row.payload), agent.publicKey)).toBe(true);
    }
    expect(result.instance.state).toBe('created'); // observed deployment never forges desired lifecycle
    expect((await installReport(id, installProof(id))).status).toBe(409);
  });

  it('refuses deployment without the SSH key sync even after template health succeeds', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    for (const [step, status] of [['fetch', 'started'], ['fetch', 'ok'], ['render', 'started'], ['render', 'ok'],
      ['health', 'started'], ['health', 'ok']]) {
      expect((await installReport(id, installProof(id, { step, status }))).status).toBe(200);
    }
    expect((await installReport(id, installProof(id, { step: 'install', status: 'deployed' }))).status).toBe(409);
  });

  it('records explicit signed redeploy/ref selection with the real actor and refuses changed sources', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    const nextTemplate = pinned.replace('a'.repeat(40), 'b'.repeat(40));
    const next = await requestInstall(ORG, HUMAN, id, { template: nextTemplate });
    expect(next).toMatchObject({ template: nextTemplate, requestId: expect.stringMatching(/^att_/) });
    const poll = await json(await installReport(id, installProof(id, { status: 'poll' })));
    expect(poll.template).toBe(nextTemplate);
    expect(poll.requestId).toBe(next.requestId);
    expect((await installReport(id, installProof(id))).status).toBe(409);
    expect((await installReport(id, installProof(id, { template: nextTemplate, requestId: next.requestId }))).status).toBe(200);
    const again = await json(await redeployInstall(request({}), context(id)));
    expect(again.template).toBe(nextTemplate);
    expect(again.requestId).not.toBe(next.requestId);
    for (const template of [pinned.replace('fictional-jin', 'other'), pinned.replace('sample-jin', 'other'), input.template]) {
      expect((await redeployInstall(request({ template }), context(id))).status).toBe(400);
    }
    const result = await json(await detail(request(undefined, 'GET'), context(id)));
    expect(result.installEvents.find((row: { type: string }) => row.type === 'instance.install.requested').payload)
      .toMatchObject({ ownerDid: ORG, actorDid: HUMAN, template: nextTemplate, generation: 1 });
  });

  it('refuses unsigned, foreign, suspended, unclaimed and destroyed install reporters', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    expect((await installReport(id, { ...installProof(id), signature: undefined })).status).toBe(400);
    expect((await installReport(id, installProof(id, {}, crypto.generateKeypair().privateKey))).status).toBe(403);
    expect((await installReport(id, installProof('inst_foreign'))).status).toBe(403);
    await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, instance.agentDid));
    expect((await installReport(id, installProof(id))).status).toBe(403);
    await database.update(identities).set({ suspendedAt: null }).where(eq(identities.id, instance.agentDid));
    await change(id, 'destroy');
    expect((await installReport(id, installProof(id))).status).toBe(409);
    const fresh = await created({ template: pinned, handle: 'unclaimed-jin' });
    expect((await installReport(fresh.instance.instanceId, installProof(fresh.instance.instanceId))).status).toBe(409);
  });

  it.each([
    { status: 'unknown' }, { step: '../bad' }, { runId: 'bad' }, { nonce: 'bad' },
    { requestId: 'foreign' }, { at: 'invalid' }, { at: '2000-01-01T00:00:00.000Z' },
    { extra: true }, { instanceId: 'bad' }, { template: 'a'.repeat(513) },
  ])('refuses invalid install proof %j', async patch => {
    const { instance } = await installFixture();
    expect((await installReport(instance.instanceId, installProof(instance.instanceId, patch))).status).toBe(400);
  });

  it('refuses out-of-order/incomplete deployment, conflicting retries and deployment after a failure', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    for (const patch of [{ status: 'ok' }, { step: 'install', status: 'deployed' }, { step: 'runtime' }, { step: 'render' }]) {
      expect((await installReport(id, installProof(id, patch))).status).toBe(409);
    }
    const first = installProof(id);
    expect((await installReport(id, first)).status).toBe(200);
    expect((await installReport(id, installProof(id, { nonce: first.nonce, status: 'ok' }))).status).toBe(409);
    expect((await installReport(id, installProof(id, { step: 'render' }))).status).toBe(409);
    expect((await installReport(id, installProof(id, { status: 'failed' }))).status).toBe(200);
    expect((await installReport(id, installProof(id, { step: 'install', status: 'deployed' }))).status).toBe(409);
  });

  it('enforces personal, business, member and delegated-agent boundaries for redeploy', async () => {
    const { instance } = await installFixture();
    const id = instance.instanceId;
    h.auth = { identity: { id: HUMAN, subtype: 'human', scope: 'actor' } };
    expect((await redeployInstall(request({}), context(id))).status).toBe(404);
    h.auth = { identity: { id: HUMAN, actingAs: OTHER, actingAsRole: 'owner' } };
    expect((await redeployInstall(request({}), context(id))).status).toBe(404);
    for (const actingAsRole of ['member', 'agent']) {
      h.auth = { identity: { id: HUMAN, actingAs: ORG, actingAsRole } };
      expect((await redeployInstall(request({}), context(id))).status).toBe(403);
    }
    h.auth = { identity: { id: instance.agentDid, subtype: 'agent', actingFor: ORG } };
    expect((await redeployInstall(request({}), context(id))).status).toBe(403);
    h.auth = { error: 'Not authenticated', status: 401 };
    expect((await redeployInstall(request({}), context(id))).status).toBe(401);
  });

  it('delivers only box-sealed existing identity once, with signed retained transitions and no secret in logs/history', async () => {
    const { instance, keys, claim } = await fixture();
    const body = exchangeBody(instance.instanceId, claim);
    expect((await exchangeClaim(post(body))).status).toBe(428);
    const approved = await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId));
    expect(approved.status).toBe(200);
    expect(await json(approved)).toEqual({ status: 'approved', instanceId: instance.instanceId });
    const response = await exchangeClaim(post(body));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const delivery = await json(response);
    const fieldKey = unwrapFieldKey(delivery.wrappedKey, delivery.senderPublicKey, keys.privateKey);
    const seed = unsealSecret(delivery.sealed, fieldKey);
    expect(crypto.getPublicKey(seed)).toBe(delivery.publicKey);
    expect(seed).toBe(h.seeds[0]);
    expect(delivery.agentDid).toBe(instance.agentDid);
    expect(() => unwrapFieldKey(delivery.wrappedKey, delivery.senderPublicKey, box().privateKey)).toThrow();
    expect((await exchangeClaim(post(body))).status).toBe(410);
    expect((await issueClaim(post({ instanceId: instance.instanceId, boxPublicKey: keys.publicKey }))).status).toBe(409);
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(409);
    const rows = (await database.select().from(attestations)).filter(row => row.contextType === 'agent.box-claim');
    expect(rows.map(row => row.type).sort()).toEqual(['instance.claim.approved', 'instance.claim.consumed', 'instance.claim.issued']);
    const stored = JSON.stringify([rows, h.log.mock.calls]);
    expect(stored).not.toContain(claim.code);
    expect(stored).not.toContain(claim.exchangeToken);
    const proof = rows.find(row => row.type === 'instance.claim.approved')!.payload as {
      contentHash: string; decidedAt: string; operatorSignature: { sig: string };
    };
    expect(crypto.verifySync(proof.operatorSignature.sig, countersignedMessage({
      contentHash: proof.contentHash, decision: 'approve', decidedAt: proof.decidedAt,
    }), humanKeys.publicKey)).toBe(true);
    expect(h.seeds).toHaveLength(1);
  });
  it.each(['success', 'write', 'resolve', 'tailnet', 'tailnet-failed'])('continues real claim routes into signed store %s without copying the key', async outcome => {
    const { instance } = await created({ template: pinned });
    await database.update(identities).set({ publicKey: humanKeys.publicKey }).where(eq(identities.id, HUMAN));
    await database.insert(identityMembers).values({ identityDid: ORG, memberDid: HUMAN, role: 'owner', addedBy: HUMAN });
    const settings = outcome.startsWith('tailnet') ? tailnetInput() : null;
    if (settings) {
      h.seeds.push(settings.authKey);
      expect((await sealTailnet(request(settings), context(instance.instanceId))).status).toBe(201);
    }
    const stateDir = await mkdtemp(join(tmpdir(), 'claim-real-routes-'));
    let printedCode = '';
    const store = memoryStore();
    const storeFailure = outcome === 'write' || outcome === 'resolve';
    if (storeFailure) store[outcome].mockRejectedValue(new Error('private upstream diagnostics'));
    const identity = await runClaim({
      instanceId: instance.instanceId, kernelOrigin: 'https://kernel.test',
      stateDir,
    }, {
      store,
      transport: async (url: string, init: RequestInit) => url.endsWith('/exchange')
        ? exchangeClaim(new Request(url, init)) : issueClaim(new Request(url, init)),
      print: (message: string) => {
        const match = /Approve box code ([A-F0-9]{12})/.exec(message);
        if (match) printedCode = match[1];
        h.log(message);
      },
      sleep: async () => {
        expect((await approveClaim(post(approval(instance.instanceId, printedCode)), context(instance.instanceId))).status).toBe(200);
      },
    });
    expect(await stat(join(stateDir, 'agent-keypair.json')).catch(() => null)).toBeNull();
    expect(identity.did).toBe(instance.agentDid);
    const checkout = await mkdtemp(join(stateDir, 'template-'));
    await writeFile(join(checkout, 'install.json'), JSON.stringify({ version: 1, steps: fictionalSteps }));
    await writeFile(join(checkout, 'install'), 'test -f "$IMAJIN_RENDERED_DIR/openclaw/openclaw.json"\n');
    const cfg = { instanceId: instance.instanceId, kernelOrigin: 'https://kernel.test', stateDir };
    const fetchSource = vi.fn(async () => ({ checkout, directory: checkout }));
    const joinTailnet = vi.fn(async (_config, _selected, credential) => {
      if (outcome === 'tailnet-failed') throw new Error(credential.authKey);
      if (joinTailnet.mock.calls.length > 1) expect(credential).toBeUndefined();
      else if (credential?.authKey !== settings?.authKey) throw new Error('Claim credential mismatch');
      return { status: 'ok', joined: true, tagApplied: true, tailnet: 'fixture.example',
        ips: ['100.100.1.2'], dnsName: 'box.fixture.ts.net.', sshdListening: true };
    });
    const options = { identity, store, fetchSource, joinTailnet, getUid: () => 1000, transport: async (url: string, init: RequestInit) =>
      url.endsWith('/tailnet/report') ? reportTailnet(new Request(url, init), context(instance.instanceId))
        : installReport(instance.instanceId, JSON.parse(init.body as string)) };
    if (outcome === 'tailnet-failed') {
      await expect(runInstall(cfg, options)).rejects.toThrow('Tailnet readiness unavailable');
      const result = await json(await detail(request(undefined, 'GET'), context(instance.instanceId)));
      expect(result.installEvents.map((row: { payload: { step: string; status: string } }) =>
        `${row.payload.step}:${row.payload.status}`)).toEqual([
        'tailnet-join:started', 'tailnet-join:failed', 'ssh-reachable:started', 'ssh-reachable:failed',
      ]);
      expect(result.installEvents[1].payload.observation).toEqual({ code: 'Tailnet readiness unavailable' });
      expect(result.installEvents[3].payload.observation.rule).toEqual(sshAccessRule(settings!.tag));
      expect(result.tailnetReadiness.check.locallyReady).toBe(false);
      expect(fetchSource).not.toHaveBeenCalled();
      await expect(readFile(join(stateDir, 'installed.json'))).rejects.toThrow();
      return;
    }
    if (storeFailure) {
      await expect(runInstall(cfg, options)).rejects.toThrow('Template install failed');
      expect(fetchSource).not.toHaveBeenCalled();
      const failed = await json(await detail(request(undefined, 'GET'), context(instance.instanceId)));
      expect(failed.installEvents.at(-1).payload).toMatchObject({ step: 'fetch', status: 'failed' });
      expect(JSON.stringify(failed)).not.toContain(h.seeds[0]);
      await expect(readFile(join(stateDir, 'installed.json'))).rejects.toThrow();
      return;
    }
    const publicKey = publicSshKey();
    const added = await changeProfileSshKey(HUMAN, HUMAN, 'add', publicKey);
    expect(await runInstall(cfg, options)).toEqual({ changed: true });
    const initial = await json(await detail(request(undefined, 'GET'), context(instance.instanceId)));
    const keyEvent = initial.installEvents.findLast((row: { payload: { step: string; status: string } }) =>
      row.payload.step === 'ssh-keys' && row.payload.status === 'ok');
    expect(keyEvent.payload.observation).toEqual({ keyCount: 1, fingerprints: [added.keys[0].fingerprint] });
    expect(JSON.stringify(initial.installEvents)).not.toContain(publicKey.split(' ')[1]);
    if (settings) {
      const sshEvent = initial.installEvents.find((row: { payload: { step: string; status: string } }) =>
        row.payload.step === 'ssh-reachable' && row.payload.status === 'failed');
      expect(sshEvent.payload.observation).toEqual({ verification: 'owner-confirmed', reachable: false,
        rule: sshAccessRule(settings.tag) });
      expect((await confirmTailnet(request({ observationId: initial.tailnetReadiness.check.observationId }),
        context(instance.instanceId))).status).toBe(200);
    }
    const authorizedPath = join(stateDir, '.ssh/authorized_keys');
    expect(await readFile(authorizedPath, 'utf8')).toBe(publicKey + '\n');
    expect(await runInstall(cfg, options)).toEqual({ changed: false });
    const unchanged = await json(await detail(request(undefined, 'GET'), context(instance.instanceId)));
    expect(unchanged.installEvents).toHaveLength(initial.installEvents.length);
    if (settings) {
      expect(joinTailnet).toHaveBeenCalledTimes(2);
      expect(identity).not.toHaveProperty('tailnet');
    }
    expect(fetchSource).toHaveBeenCalledTimes(1);
    await changeProfileSshKey(HUMAN, HUMAN, 'remove', added.keys[0].fingerprint);
    expect((await redeployInstall(request({}), context(instance.instanceId))).status).toBe(201);
    expect(await runInstall(cfg, options)).toEqual({ changed: true });
    expect(await readFile(authorizedPath, 'utf8')).toBe('');
    const result = await json(await detail(request(undefined, 'GET'), context(instance.instanceId)));
    expect(result.installEvents.at(-1).payload.status).toBe('deployed');
    const declarations = result.installEvents.filter((row: { payload: { steps?: unknown } }) => row.payload.steps);
    expect(declarations).toHaveLength(2);
    for (const declaration of declarations) expect(declaration.payload.steps).toEqual(fictionalSteps);
    if (settings) {
      const observations = result.installEvents.filter((row: { payload: { observation?: unknown } }) => row.payload.observation);
      expect(observations).toHaveLength(6);
      expect(observations.findLast((row: { payload: { step: string } }) =>
        row.payload.step === 'ssh-reachable').payload).toMatchObject({
        status: 'ok', observation: { verification: 'owner-confirmed', reachable: true },
      });
      const publicKey = crypto.getPublicKey(h.seeds[0]);
      for (const row of observations) {
        expect(crypto.verifySync(row.payload.signature, installMessage(row.payload), publicKey)).toBe(true);
      }
      const cards = await json(await boxCards(request(undefined, 'GET')));
      expect(cards.cards[0].rows.find((row: { id: string }) => row.id === 'box:access').status).toBe('Ready');
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 151_000);
      const expired = await json(await boxCards(request(undefined, 'GET')));
      expect(expired.cards[0].rows.find((row: { id: string }) => row.id === 'box:access').status).toBe('Pending');
    }
    expect(store.write).toHaveBeenCalledTimes(1);
    const metadata = await readFile(join(stateDir, 'identity.json'), 'utf8');
    expect(metadata).not.toContain(h.seeds[0]);
    const installed = JSON.parse(store.values.get(identity.keypair.id));
    expect(crypto.getPublicKey(installed.privateKey)).toBe(crypto.getPublicKey(h.seeds[0]));
    expect(crypto.getPublicKey(installed.privateKey)).toBe(installed.publicKey);
  });
  it('serializes simultaneous exchange attempts to one delivery', async () => {
    const { instance, claim } = await fixture();
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(200);
    const results = await Promise.all([1, 2].map(() => exchangeClaim(post(exchangeBody(instance.instanceId, claim)))));
    expect(results.map(result => result.status).sort()).toEqual([200, 410]);
  });
  it('refuses expired approval and exchange without consuming or unsealing', async () => {
    const { instance, claim } = await fixture();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + BOX_CLAIM_TTL_MS + 1);
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(410);
    expect((await exchangeClaim(post(exchangeBody(instance.instanceId, claim)))).status).toBe(410);
  });
  it('refuses a foreign instance, foreign owner, guessed token and changed approval intent without spending the rightful claim', async () => {
    const { instance, claim } = await fixture();
    const other = (await created({ handle: 'second-jin' })).instance;
    expect((await exchangeClaim(post(exchangeBody(other.instanceId, claim)))).status).toBe(404);
    expect((await exchangeClaim(post({ ...exchangeBody(instance.instanceId, claim), exchangeToken: randomBytes(32).toString('hex') }))).status).toBe(404);
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(other.instanceId))).status).toBe(403);
    h.auth = { identity: { id: HUMAN, actingAs: OTHER, actingAsRole: 'owner' } };
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(404);
    h.auth = { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'owner' } };
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(200);
  });
  it.each([
    { error: 'Unauthenticated', status: 401 }, { error: 'Denied act-as', status: 403 },
    { identity: { id: HUMAN, subtype: 'human' } },
    { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'member' } },
    { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'agent' } },
    { identity: { id: HUMAN, actingAs: ORG, actingAsRole: 'owner', subtype: 'agent' } },
    { identity: { id: HUMAN, actingFor: ORG } },
  ])('refuses non-owner principal context %j', async auth => {
    const { instance, claim } = await fixture();
    h.auth = auth;
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status)
      .toBe('status' in auth ? auth.status : ('actingAs' in auth.identity || 'actingFor' in auth.identity ? 403 : 404));
  });
  it.each(['admin', 'member'])('rechecks live membership, refusing a stored %s despite stale owner session', async role => {
    const { instance, claim } = await fixture();
    await database.update(identityMembers).set({ role });
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(403);
  });
  it.each(['removed', 'service-restricted', 'suspended-human'])('refuses stale owner standing at approval and exchange: %s', async failure => {
    const { instance, claim } = await fixture();
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(200);
    if (failure === 'removed') await database.update(identityMembers).set({ removedAt: new Date() });
    if (failure === 'service-restricted') await database.update(identityMembers).set({ allowedServices: ['pay'] });
    if (failure === 'suspended-human') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, HUMAN));
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(403);
    expect((await exchangeClaim(post(exchangeBody(instance.instanceId, claim)))).status).toBe(403);
  });
  it('refuses missing, revoked, wrong-key, tampered or stale signatures', async () => {
    const { instance, claim } = await fixture();
    const good = approval(instance.instanceId, claim.code);
    for (const patch of [
      { operatorSignature: undefined }, { operatorSignature: {} }, { decidedAt: 'invalid' },
      { decidedAt: new Date(Date.now() - 120_000).toISOString() }, { extra: true },
    ]) expect((await approveClaim(post({ ...good, ...patch }), context(instance.instanceId))).status).toBe(400);
    const wrong = generateKeypair();
    const bad = { ...good, operatorSignature: { ...good.operatorSignature, keyId: wrong.publicKey } };
    expect((await approveClaim(post(bad), context(instance.instanceId))).status).toBe(403);
    expect((await approveClaim(post({ ...good, code: '123456ABCDEF' }), context(instance.instanceId))).status).toBe(403);
    await database.update(identities).set({ publicKey: wrong.publicKey }).where(eq(identities.id, HUMAN));
    expect((await approveClaim(post(good), context(instance.instanceId))).status).toBe(403);
  });
  it('refuses destroyed/hosted instances and unknown ids before issuing', async () => {
    const { instance, keys } = await fixture();
    await change(instance.instanceId, 'destroy');
    expect((await issueClaim(post({ instanceId: instance.instanceId, boxPublicKey: keys.publicKey }))).status).toBe(409);
    const hosted = (await created({ handle: 'hosted-jin', target: 'imajin-ml' })).instance;
    expect((await issueClaim(post({ instanceId: hosted.instanceId, boxPublicKey: keys.publicKey }))).status).toBe(409);
    expect((await issueClaim(post({ instanceId: 'inst_unknown', boxPublicKey: keys.publicKey }))).status).toBe(404);
  });
  it.each([null, [], {}, { instanceId: 'bad' }, { instanceId: 'inst_unknown', boxPublicKey: 'no' },
    { instanceId: 'inst_unknown', boxPublicKey: '0'.repeat(64) },
    { instanceId: 'inst_unknown', boxPublicKey: 'f'.repeat(64), ownerDid: ORG },
  ])('rejects malformed issuance input %j', async body => {
    expect((await issueClaim(post(body))).status).toBe(400);
  });
  it.each([null, [], {}, { instanceId: 'bad' },
    { instanceId: 'inst_unknown', claimId: 'bad', exchangeToken: 'bad' },
    { instanceId: 'inst_unknown', claimId: `bclaim_${'a'.repeat(32)}`, exchangeToken: 'bad' },
    { instanceId: 'inst_unknown', claimId: `bclaim_${'a'.repeat(32)}`, exchangeToken: 'a'.repeat(64), extra: true },
  ])('rejects malformed exchange input %j', async body => {
    expect((await exchangeClaim(post(body))).status).toBe(400);
  });
  it('refuses malformed JSON and applies admission limits before any storage work', async () => {
    expect((await issueClaim(new Request('https://kernel.test', { method: 'POST', body: '{' }))).status).toBe(400);
    const request = post({});
    for (let i = 0; i < 60; i++) rateLimit(`owner-box:${new URL(request.url).pathname}:${request.headers.get('x-forwarded-for')}`, 60, 60_000);
    expect((await issueClaim(request)).status).toBe(429);
  });
  it('bounds pending claim spam without invalidating the owner code already printed', async () => {
    const { instance, keys, claim } = await fixture();
    for (let i = 0; i < 4; i++) expect((await issueClaim(post({ instanceId: instance.instanceId, boxPublicKey: keys.publicKey }))).status).toBe(201);
    expect((await issueClaim(post({ instanceId: instance.instanceId, boxPublicKey: keys.publicKey }))).status).toBe(429);
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(200);
  });
  it('rolls consumption back on vault/signing failures and redacts diagnostics', async () => {
    const { instance, claim } = await fixture();
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(200);
    const spy = vi.spyOn(await import('@/src/lib/vault/agent-key-delivery'), 'sealAgentKeyToBox');
    spy.mockRejectedValueOnce(new Error(h.seeds[0]));
    const response = await exchangeClaim(post(exchangeBody(instance.instanceId, claim)));
    expect(response.status).toBe(503);
    await json(response);
    spy.mockRestore();
    const signing = vi.spyOn(await import('../emit-mechanical-attestation'), 'prepareMechanicalAttestation');
    signing.mockRejectedValueOnce(new Error(h.seeds[0]));
    expect((await exchangeClaim(post(exchangeBody(instance.instanceId, claim)))).status).toBe(503);
    signing.mockRestore();
    expect((await exchangeClaim(post(exchangeBody(instance.instanceId, claim)))).status).toBe(200);
  });
  it.each(['inactive', 'expired', 'wrong-purpose', 'suspended', 'tier1', 'missing-entry', 'tampered-entry'])('refuses unavailable custody: %s', async failure => {
    const { instance, claim } = await fixture();
    expect((await approveClaim(post(approval(instance.instanceId, claim.code)), context(instance.instanceId))).status).toBe(200);
    if (failure === 'inactive') await database.update(vaultDelegationGrants).set({ status: 'revoked' });
    if (failure === 'expired') await database.update(vaultDelegationGrants).set({ expiresAt: new Date(0) });
    if (failure === 'wrong-purpose') await database.update(vaultDelegationGrants).set({ purpose: 'wrong' });
    if (failure === 'suspended') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, instance.agentDid));
    if (failure === 'tier1') { vi.stubEnv('VAULT_OWNER_X_PUB', nodeKeys.publicKey); vi.stubEnv('VAULT_OWNER_ED_PUB', nodeKeys.publicKey); }
    if (failure === 'missing-entry') h.vault.entries = [];
    if (failure === 'tampered-entry') h.vault.entries[0].nonce = 'tampered';
    expect((await exchangeClaim(post(exchangeBody(instance.instanceId, claim)))).status).toBe(503);
    const rows = await database.select().from(attestations);
    expect(rows.some(row => row.type === 'instance.claim.consumed')).toBe(false);
  });
});
