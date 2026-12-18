import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { is, SQL, eq } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { NextRequest } from 'next/server';
import { canonicalize, crypto, provideInternalApiKey, requireAuth, validateActingAs } from '@imajin/auth';
import * as schema from '@/src/db/schemas/auth';
import * as vaultSchema from '@/src/db/schemas/vault';
import * as registrySchema from '@/src/db/schemas/registry';
import * as oauthSchema from '@/src/db/schemas/oauth';
import { didFromPublicKey } from '../crypto';

const fixture = vi.hoisted(() => ({ db: null as unknown, nodeDid: vi.fn(), models: vi.fn(), admin: vi.fn() }));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(), requireAdmin: fixture.admin,
}));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'),
  ...await import('@/src/db/schemas/vault'),
  ...await import('@/src/db/schemas/registry'),
  ...await import('@/src/db/schemas/media'),
  ...await import('@/src/db/schemas/oauth'),
  get db() { return fixture.db; },
}));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: fixture.nodeDid }));
vi.mock('@imajin/bus', () => ({
  publish: vi.fn().mockResolvedValue(undefined), registerReactor: vi.fn(),
}));
// Catalog loading is external. JWT verification, scope checking, principal
// resolution and the discovery route remain real.
vi.mock('@/src/lib/inference/brain', () => ({ listUsableModels: fixture.models }));

// Only auth-service transport, node identity and bus transport are substituted.
// Provisioning, minting, controller membership queries, grant signing, authority
// resolution and even the controller route's vault-backed internal key are real.
import { POST as provision } from '@/app/auth/api/agents/provision/route';
import { GET as listProvisions } from '@/app/auth/api/agents/provision/route';
import { GET as getProvision } from '@/app/auth/api/agents/provision/[id]/route';
import { GET as getBundle } from '@/app/auth/api/agents/provision/[id]/bundle/route';
import { POST as createAgent, GET as listAgents } from '@/app/auth/api/agents/route';
import { POST as adoption } from '@/app/auth/api/agents/adopt/route';
import { GET as controller } from '@/app/auth/api/groups/[groupDid]/controllers/[controllerDid]/route';
import { POST as introspect } from '@/app/auth/api/internal/grants/introspect/route';
import { POST as verifyDelegation } from '@/app/auth/api/internal/verify-delegation/route';
import { resolveAgentAuthority } from '../agent-authority';
import { revokeGrant, issueGrant, introspectGrant } from '../grants';
import { POST as bindingDecision } from '@/app/auth/api/agents/provision/[id]/binding/route';
import { GET as myAgents } from '@/app/auth/api/agents/mine/route';
import { suspendEmployeeAgents, parseBindingDecision } from '../agent-employee-binding';
import { recordBootStatus } from '../agent-provisioner';
import { POST as suspendAccount } from '@/app/api/admin/users/[did]/suspend/route';
import { authorizeEvidencePublisher } from '@/src/lib/turn-evidence/authorize-publisher';
import { getInternalSecret } from '@/src/lib/vault/internal-secret';
import { mintAgentIdentity } from '../agent-identity';
import { backfillAgentApps, AGENT_APP_SCOPES, AGENT_CALLBACK_URL } from '../agent-app';
import { POST as mintToken } from '@/app/auth/api/apps/token/route';
import { POST as verifyToken } from '@/app/auth/api/apps/token/verify/route';
import { GET as usableModels } from '@/app/infer/v1/models/usable/route';
import { verifyAppToken } from '../jwt';
import { listRegisteredApps } from '@/src/lib/apps/registered-apps';
import { gitAuthority } from '@/src/lib/github/git-authority';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const HUMAN = 'did:imajin:provision-human';
const ORG = 'did:imajin:provision-org';
const OTHER_ORG = 'did:imajin:provision-other-org';
const NODE = 'did:imajin:provision-node';
const nodeKeys = crypto.generateKeypair();
const pg = new PGlite();
const database = drizzle(pg, { schema });
let internalKey: string;

const authTables = [
  schema.identities, schema.identityMembers, schema.attestations, schema.agentProvisions,
  schema.delegationGrants, schema.delegationGrantCapabilities, schema.delegationGrantEvents,
  schema.challenges, schema.agentKnocks,
  schema.channelLinks, oauthSchema.appAuthorizationUsage, oauthSchema.oauthRefreshTokens,
  registrySchema.registryApps, registrySchema.systemEvents, registrySchema.appLogs,
];

/** Derive columns/defaults from production, including any new grant outbox column. */
function createTable(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const columns = config.columns.map(column => {
    let defaultSql = '';
    if (column.default !== undefined) {
      const value = is(column.default, SQL)
        ? dialect.sqlToQuery(column.default).sql
        : `'${String(typeof column.default === 'object' ? JSON.stringify(column.default) : column.default).replaceAll("'", "''")}'`;
      defaultSql = ` DEFAULT ${value}`;
    }
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${column.isUnique ? ' UNIQUE' : ''}${defaultSql}`;
  });

  return `CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(', ')})`;
}

function request(path: string, options: {
  method?: string; actor?: string; actingAs?: string; actingFor?: string; body?: unknown;
} = {}) {
  return new NextRequest(`https://kernel.test/auth/api/${path}`, {
    method: options.method ?? 'POST',
    headers: {
      authorization: `Bearer ${options.actor ?? HUMAN}`,
      'content-type': 'application/json',
      ...(options.actingAs ? { 'x-acting-as': options.actingAs } : {}),
      ...(options.actingFor ? { 'x-acting-for': options.actingFor } : {}),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function upstream(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.pathname === '/api/apps/token/verify') return verifyToken(new NextRequest(url, init));
  if (url.pathname === '/api/validate') {
    const { token: actor } = JSON.parse(String(init?.body));
    const [identity] = await database.select().from(schema.identities).where(eq(schema.identities.id, actor));
    return Response.json({ valid: Boolean(identity), identity });
  }
  const match = /^\/api\/groups\/([^/]+)\/controllers\/([^/]+)$/.exec(url.pathname);
  if (match) {
    return controller(new NextRequest(url, init), {
      params: Promise.resolve({ groupDid: decodeURIComponent(match[1]), controllerDid: decodeURIComponent(match[2]) }),
    });
  }
  if (url.pathname === '/api/internal/verify-delegation') {
    return verifyDelegation(new NextRequest(url, init));
  }
  // The real vault self-provisioner emits its mechanical notification via
  // the upstream auth service; this response grants no membership/authority.
  if (url.pathname === '/api/attestations/internal') return Response.json({ id: 'fixture-notification' });
  throw new Error(`Unexpected upstream request: ${url.pathname}`);
}

beforeAll(async () => {
  await pg.waitReady;
  fixture.db = database;
  await pg.exec('CREATE SCHEMA auth; CREATE SCHEMA kernel; CREATE SCHEMA registry;');
  for (const table of [...authTables, vaultSchema.internalSecretProvisions, vaultSchema.vaultDelegationGrants, vaultSchema.vaultOwnerEnvelopes]) {
    await pg.exec(createTable(table));
  }
  await pg.exec(`
    CREATE UNIQUE INDEX uniq_provision ON kernel.internal_secret_provisions (owner_did, purpose);
    CREATE UNIQUE INDEX uniq_vwe ON kernel.vault_owner_envelopes (field, key_id);
    CREATE UNIQUE INDEX uniq_vault_delegation_active ON kernel.vault_delegation_grants (subject, granted_to, field, key_id) WHERE status = 'active';
    CREATE UNIQUE INDEX uniq_channel_links_pair ON auth.channel_links (channel, channel_uid, app_did);
    CREATE TABLE kernel.app_provisions (app_did text, created_at timestamptz);
    CREATE TABLE kernel.app_signing_key_claims (app_did text, created_at timestamptz, claimed_at timestamptz);
  `);
  vi.stubEnv('AUTH_PRIVATE_KEY', nodeKeys.privateKey);
  vi.stubEnv('VAULT_PATH', join(await mkdtemp(join(tmpdir(), 'org-provision-')), 'vault.json'));
  vi.stubEnv('VAULT_ALLOW_BOOTSTRAP', '1');
  vi.stubEnv('VAULT_OWNER_X_PUB', '');
  vi.stubEnv('VAULT_OWNER_ED_PUB', '');
  vi.stubGlobal('fetch', vi.fn(upstream));
  internalKey = await getInternalSecret('kernel.attestation-internal-api-key');
});

beforeEach(async () => {
  await pg.exec(`TRUNCATE ${authTables.map(table => {
    const config = getTableConfig(table);
    return `"${config.schema}"."${config.name}"`;
  }).join(', ')} CASCADE`);
  vi.stubEnv('AUTH_PRIVATE_KEY', nodeKeys.privateKey);
  await database.insert(schema.identities).values([
    { id: HUMAN, scope: 'actor', subtype: 'human', publicKey: crypto.generateKeypair().publicKey },
    { id: ORG, scope: 'business', publicKey: crypto.generateKeypair().publicKey },
    { id: OTHER_ORG, scope: 'community', publicKey: crypto.generateKeypair().publicKey },
  ]);
  await database.insert(schema.identityMembers).values({ identityDid: ORG, memberDid: HUMAN, role: 'owner' });
  fixture.nodeDid.mockResolvedValue(NODE);
  provideInternalApiKey(internalKey);
  vi.stubEnv('AUTH_INTERNAL_API_KEY', internalKey);
  vi.stubEnv('AUTH_SERVICE_URL', 'https://auth.fixture.test');
  vi.stubEnv('AGENT_AUTHORITY_MODE', 'grants-first');
  fixture.models.mockReset().mockResolvedValue([]);
  vi.stubGlobal('fetch', vi.fn(upstream));
});
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await pg.close();
});

describe('direct agent handle enforcement (#3421)', () => {
  it('creates exact freely chosen Jin handles, with readable duplicate errors and unchanged historical handles', async () => {
    await database.update(schema.identities).set({ handle: 'ryan' }).where(eq(schema.identities.id, HUMAN));
    const historical = 'ryan-jin-ryan-jin';
    await database.insert(schema.identities).values({
      id: 'did:imajin:historical-doubled', scope: 'actor', subtype: 'agent',
      publicKey: crypto.generateKeypair().publicKey, handle: historical,
    });
    for (const handle of ['ryan-jin', 'ryan-artifact-jin']) {
      const response = await createAgent(request('agents', { body: { handle } }));
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ handle });
    }
    const duplicate = await createAgent(request('agents', { body: { handle: 'ryan-jin' } }));
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: 'Handle @ryan-jin is already taken' });
    expect(await database.select({ handle: schema.identities.handle }).from(schema.identities)
      .where(eq(schema.identities.id, 'did:imajin:historical-doubled'))).toEqual([{ handle: historical }]);
  });

  it('rejects API bypasses and retains the org provision boundary using the acting handle', async () => {
    await database.update(schema.identities).set({ handle: 'ryan' }).where(eq(schema.identities.id, HUMAN));
    await database.update(schema.identities).set({ handle: 'artifact' }).where(eq(schema.identities.id, ORG));
    for (const handle of ['travel', 'ryan-artifact', 'ryan-jin-', 'ryan-jinx']) {
      const response = await createAgent(request('agents', { body: { handle, provisionId: 'untrusted' } }));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('Agent handle must end with -jin');
    }
    const freeName = await createAgent(request('agents', { actingAs: ORG, body: { handle: 'ryan-jin' } }));
    expect(freeName.status).toBe(403);
    expect((await freeName.json()).error).toContain('Provision agent');
    const orgCreate = await createAgent(request('agents', { actingAs: ORG, body: { handle: 'artifact-jin' } }));
    expect(orgCreate.status).toBe(403);
    expect((await orgCreate.json()).error).toContain('Provision agent');
    expect(await database.select().from(schema.identities).where(eq(schema.identities.subtype, 'agent'))).toEqual([]);
  });
});

function expectNoPrivateKey(content: string, privateKey: string) {
  // A failing isolation assertion must not print the generated private key.
  const redacted = content.replaceAll(privateKey, '[unexpected private key]');
  expect(redacted).not.toContain('[unexpected private key]');
  expect(redacted).not.toContain('"privateKey"');
}

describe('employee accepts organization agents (#3584)', () => {
  const employee = 'did:imajin:employee';
  const replacement = 'did:imajin:replacement';
  beforeEach(async () => {
    await database.insert(schema.identities).values([employee, replacement].map(id => ({
      id, scope: 'actor', subtype: 'human', publicKey: crypto.generateKeypair().publicKey,
    })));
    await database.insert(schema.identityMembers).values([employee, replacement].map(memberDid => ({
      identityDid: ORG, memberDid, role: 'member',
    })));
  });
  async function pending(extra: Record<string, unknown> = {}) {
    const servingDid = String(extra.servingDid ?? ORG);
    const response = await provision(request('agents/provision', { actingAs: servingDid, body: {
      servingDid, employeeDid: employee, handle: 'employee-org-jin', name: 'Employee Jin',
      harness: 'nanoclaw', placement: 'local', scopes: ['messages:write'], ...extra,
    } }));
    expect(response.status).toBe(201);
    return response.json();
  }
  function decide(id: string, actor = employee, action = 'accept', fields = {}, actingAs?: string) {
    return bindingDecision(request(`agents/provision/${id}/binding`, {
      actor, actingAs, body: { action, version: 1, ...fields },
    }), { params: Promise.resolve({ id }) });
  }
  async function stored(id: string) {
    return (await database.select().from(schema.agentProvisions).where(eq(schema.agentProvisions.id, id)))[0];
  }
  async function agent(did: string) {
    return (await database.select().from(schema.identities).where(eq(schema.identities.id, did)))[0];
  }
  it('holds grants, runtime and billing until the bound employee accepts with a verified signed record', async () => {
    const { provision: row } = await pending();
    expect(row).toMatchObject({ bindingStatus: 'pending', status: 'pending', employeeDid: employee, bindingVersion: 1 });
    expect((await agent(row.agentDid)).suspendedAt).not.toBeNull();
    expect(await database.select().from(schema.delegationGrants)).toEqual([]);
    expect(row.envelopeManifest).toBeNull();
    fixture.admin.mockResolvedValue({ id: HUMAN });
    expect((await suspendAccount(request('admin/suspend'), {
      params: Promise.resolve({ did: row.agentDid }),
    })).status).toBe(409);
    const params = { params: Promise.resolve({ id: row.id }) };
    expect((await getBundle(request('bundle', { method: 'GET', actingAs: ORG }), params)).status).toBe(409);
    await expect(recordBootStatus(row.id, 'booted')).rejects.toMatchObject({ status: 409 });
    await issueGrant({ delegatorDid: ORG, agentDid: row.agentDid, actorDid: HUMAN,
      capabilities: ['messages:read'], audience: { type: 'all' } });
    expect((await introspectGrant({ agentDid: row.agentDid, capability: 'messages:read' })).authorized).toBe(false);
    expect((await decide(row.id, HUMAN)).status).toBe(403);
    expect((await decide(row.id, replacement)).status).toBe(403);
    const response = await decide(row.id);
    expect(response.status).toBe(200);
    const { attestationId } = await response.json();
    expect(await stored(row.id)).toMatchObject({ bindingStatus: 'accepted', status: 'envelope_rendered' });
    expect((await agent(row.agentDid)).suspendedAt).toBeNull();
    expect((await introspectGrant({ agentDid: row.agentDid, capability: 'messages:write' })).authorized).toBe(true);
    const [record] = await database.select().from(schema.attestations).where(eq(schema.attestations.id, attestationId));
    expect(record.payload).toMatchObject({ actorDid: employee, employeeDid: employee, orgDid: ORG,
      agentDid: row.agentDid, action: 'accept', version: 1 });
    expect(crypto.verifySync(record.signature, canonicalize({
      subject_did: record.subjectDid, type: record.type, context_id: record.contextId,
      context_type: record.contextType, payload: record.payload, issued_at: record.issuedAt.getTime(),
    }), nodeKeys.publicKey)).toBe(true);
    expect((await getBundle(request('bundle', { method: 'GET', actingAs: ORG }), params)).status).toBe(200);
    expect((await decide(row.id)).status).toBe(409);
  });
  it('does not overwrite suspension when membership is removed during pending minting', async () => {
    const mint = await import('../agent-identity');
    const original = mint.mintAgentIdentity;
    const spy = vi.spyOn(mint, 'mintAgentIdentity').mockImplementationOnce(async input => {
      const result = await original(input);
      await database.transaction(tx => suspendEmployeeAgents(tx as never, employee, HUMAN, ORG));
      return result;
    });
    try {
      const { provision: row } = await pending();
      expect(row).toMatchObject({ bindingStatus: 'suspended', status: 'suspended' });
      expect((await agent(row.agentDid)).suspendedAt).not.toBeNull();
      expect(await database.select().from(schema.delegationGrants)).toEqual([]);
    } finally { spy.mockRestore(); }
  });
  it.each([undefined, ORG])('uses the session employee, not the acting organization (%s)', async actingAs => {
    const { provision: row } = await pending();
    expect((await decide(row.id, employee, 'accept', {}, actingAs)).status).toBe(200);
    expect((await stored(row.id)).employeeDid).toBe(employee);
  });
  it('declines by retaining and revoking the provision; cannot later accept it', async () => {
    const { provision: row } = await pending();
    expect((await decide(row.id, employee, 'decline')).status).toBe(200);
    expect(await stored(row.id)).toMatchObject({ bindingStatus: 'declined', status: 'revoked', agentDid: row.agentDid });
    expect((await stored(row.id)).revokedAt).not.toBeNull();
    expect((await agent(row.agentDid)).suspendedAt).not.toBeNull();
    expect((await decide(row.id)).status).toBe(409);
  });
  it('lists only the session employee across orgs and supports self-revocation without deleting or releasing handles', async () => {
    const { provision: first } = await pending();
    await database.insert(schema.identityMembers).values([
      { identityDid: OTHER_ORG, memberDid: HUMAN, role: 'owner' },
      { identityDid: OTHER_ORG, memberDid: employee, role: 'member' },
    ]);
    const { provision: second } = await pending({ servingDid: OTHER_ORG, handle: 'employee-other-jin' });
    await pending({ employeeDid: replacement, handle: 'replacement-jin' });
    for (const actingAs of [undefined, ORG]) {
      const response = await myAgents(request('agents/mine', { method: 'GET', actor: employee, actingAs }));
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.json();
      expect(body.employeeDid).toBe(employee);
      expect(body.agents.map((item: { id: string }) => item.id).sort()).toEqual([first.id, second.id].sort());
      expect(body.agents.every((item: Record<string, unknown>) => !('model' in item) && !('keypair' in item))).toBe(true);
    }
    expect((await decide(first.id)).status).toBe(200);
    expect((await decide(first.id, replacement, 'revoke')).status).toBe(403);
    expect((await decide(first.id, employee, 'revoke')).status).toBe(200);
    expect(await stored(first.id)).toMatchObject({ bindingStatus: 'revoked', status: 'suspended' });
    expect(await agent(first.agentDid)).toMatchObject({ handle: first.handle, suspendedAt: expect.any(Date) });
    expect((await introspectGrant({ agentDid: first.agentDid, capability: 'messages:write' })).authorized).toBe(false);
  });
  it('suspends removed members and requires admin rebind plus fresh employee acceptance', async () => {
    const { provision: row } = await pending();
    await decide(row.id);
    await database.transaction(async tx => {
      await suspendEmployeeAgents(tx as never, employee, HUMAN, ORG);
      await tx.update(schema.identityMembers).set({ removedAt: new Date() })
        .where(eq(schema.identityMembers.memberDid, employee));
    });
    expect(await stored(row.id)).toMatchObject({ status: 'suspended', bindingStatus: 'suspended' });
    expect(await agent(row.agentDid)).toMatchObject({ handle: row.handle, suspendedAt: expect.any(Date) });
    expect((await decide(row.id, replacement, 'rebind', { employeeDid: replacement }, ORG)).status).toBe(403);
    expect((await decide(row.id, HUMAN, 'rebind', { employeeDid: replacement })).status).toBe(403);
    expect((await decide(row.id, HUMAN, 'rebind', { employeeDid: ORG }, ORG)).status).toBe(403);
    expect((await decide(row.id, HUMAN, 'rebind', { employeeDid: replacement }, ORG)).status).toBe(200);
    expect(await stored(row.id)).toMatchObject({ employeeDid: replacement, bindingVersion: 2, bindingStatus: 'pending' });
    expect((await decide(row.id, employee)).status).toBe(403);
    expect((await decide(row.id, replacement)).status).toBe(409);
    expect((await decide(row.id, replacement, 'accept', { version: 2 })).status).toBe(200);
  });
  it('suspends all employee assignments on account suspension and does not auto-resume them', async () => {
    const { provision: row } = await pending();
    await decide(row.id);
    fixture.admin.mockResolvedValue({ id: HUMAN });
    const params = { params: Promise.resolve({ did: employee }) };
    expect((await suspendAccount(request('admin/suspend'), params)).status).toBe(200);
    expect((await stored(row.id)).bindingStatus).toBe('suspended');
    expect((await suspendAccount(request('admin/suspend'), params)).status).toBe(200);
    expect((await agent(row.agentDid)).suspendedAt).not.toBeNull();
    expect((await decide(row.id)).status).toBe(409);
  });
  it('rolls back grant, activation and consent on signing failure', async () => {
    const { provision: row } = await pending();
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    expect((await decide(row.id)).status).toBe(503);
    expect((await stored(row.id)).bindingStatus).toBe('pending');
    expect((await agent(row.agentDid)).suspendedAt).not.toBeNull();
    expect(await database.select().from(schema.delegationGrants)).toEqual([]);
  });
  it.each(['nonmember', 'removed', 'suspended', 'agent', 'org'])('refuses a third-party %s employee before minting', async boundary => {
    if (boundary === 'nonmember') await database.update(schema.identityMembers).set({ memberDid: replacement })
      .where(eq(schema.identityMembers.memberDid, employee));
    if (boundary === 'removed') await database.update(schema.identityMembers).set({ removedAt: new Date() })
      .where(eq(schema.identityMembers.memberDid, employee));
    if (boundary === 'suspended') await database.update(schema.identities).set({ suspendedAt: new Date() })
      .where(eq(schema.identities.id, employee));
    if (boundary === 'agent') await database.update(schema.identities).set({ subtype: 'agent' })
      .where(eq(schema.identities.id, employee));
    const response = await provision(request('agents/provision', { actingAs: ORG, body: {
      servingDid: ORG, employeeDid: boundary === 'org' ? ORG : employee,
      name: 'Forbidden', handle: 'forbidden-jin', harness: 'nanoclaw', placement: 'local', scopes: [],
    } }));
    expect(response.status).toBe(403);
    expect(await database.select().from(schema.agentProvisions)).toEqual([]);
  });
  it('refuses an agent session, missing provision, removed employee and stale decisions', async () => {
    const { provision: row } = await pending();
    expect((await decide('missing')).status).toBe(404);
    expect((await decide(row.id, row.agentDid)).status).toBe(403);
    expect((await decide(row.id, employee, 'accept', { version: 2 })).status).toBe(409);
    await database.update(schema.identityMembers).set({ removedAt: new Date() })
      .where(eq(schema.identityMembers.memberDid, employee));
    expect((await decide(row.id)).status).toBe(403);
  });
  it.each([null, [], {}, { action: 'accept', version: 0 }, { action: 'accept', version: 1.5 },
    { action: 'accept', version: 1, employeeDid: employee }, { action: 'rebind', version: 1 },
    { action: 'rebind', version: 1, employeeDid: 'bad' }, { action: 'accept', version: 1, extra: true },
    { action: 'unknown', version: 1 }])('rejects invalid binding input %j', raw => {
    expect(() => parseBindingDecision(raw)).toThrow();
  });
});

describe('one-time provision key handoff', () => {
  it.each([false, true])('hands a real local signing key to the verified owner, not storage or replay (org=%s)', async org => {
    const servingDid = org ? ORG : HUMAN;
    const actingAs = org ? ORG : undefined;
    const body = { servingDid, handle: 'local-handoff-jin', name: 'Local', harness: 'nanoclaw', placement: 'local',
      scopes: ['messages:write'], idempotencyKey: 'one-time-local' };
    const response = await provision(request('agents/provision', { actingAs, body }));
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const fresh = await response.json();
    expect(fresh.keypair).toEqual({ privateKey: expect.any(String), publicKey: expect.any(String) });
    expect(didFromPublicKey(fresh.keypair.publicKey)).toBe(fresh.provision.agentDid);
    const challenge = crypto.generateKeypair().publicKey;
    expect(crypto.verifySync(crypto.signSync(challenge, fresh.keypair.privateKey), challenge, fresh.keypair.publicKey)).toBe(true);
    const replay = await provision(request('agents/provision', { actingAs, body }));
    expect(await replay.json()).toEqual({ provision: fresh.provision });
    const params = { params: Promise.resolve({ id: fresh.provision.id }) };
    const reads = [
      await listProvisions(request('agents/provision', { method: 'GET', actingAs })),
      await getProvision(request(`agents/provision/${fresh.provision.id}`, { method: 'GET', actingAs }), params),
      await getBundle(request(`agents/provision/${fresh.provision.id}/bundle`, { method: 'GET', actingAs }), params),
    ];
    for (const read of reads) {
      expect(read.status).toBe(200);
      const content = await read.text();
      expectNoPrivateKey(content, fresh.keypair.privateKey);
    }
    for (const table of authTables) {
      const content = JSON.stringify(await database.select().from(table));
      expectNoPrivateKey(content, fresh.keypair.privateKey);
    }
  });

  it.each([false, true])('keeps hosted keys out of the response (org=%s)', async org => {
    const response = await provision(request('agents/provision', { actingAs: org ? ORG : undefined,
      body: { servingDid: org ? ORG : HUMAN, handle: 'hosted-handoff-jin', name: 'Hosted',
        harness: 'openclaw', placement: 'hosted', scopes: [] },
    }));
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result).not.toHaveProperty('keypair');
    expect(result.provision.status).toBe('awaiting_boot');
  });

  it.each(['member', 'auth-excluded', 'removed'])('refuses local key creation for an unauthorized %s controller', async boundary => {
    await database.update(schema.identityMembers).set({
      ...(boundary === 'member' ? { role: 'member' } : {}),
      ...(boundary === 'auth-excluded' ? { allowedServices: ['pay'] } : {}),
      ...(boundary === 'removed' ? { removedAt: new Date() } : {}),
    }).where(eq(schema.identityMembers.memberDid, HUMAN));
    const response = await provision(request('agents/provision', { actingAs: ORG,
      body: { servingDid: ORG, handle: 'forbidden-jin', name: 'Forbidden', harness: 'openclaw', placement: 'local', scopes: [] },
    }));
    expect(response.status).toBe(403);
    expect(await database.select().from(schema.agentProvisions)).toEqual([]);
    expect(await database.select().from(schema.identities).where(eq(schema.identities.subtype, 'agent'))).toEqual([]);
  });
});

describe('provision agent handle enforcement (#3421)', () => {
  beforeEach(async () => {
    await database.update(schema.identities).set({ handle: 'ryan' }).where(eq(schema.identities.id, HUMAN));
    await database.update(schema.identities).set({ handle: 'artifact' }).where(eq(schema.identities.id, ORG));
  });

  it.each([
    { org: false, handle: undefined }, { org: true, handle: undefined },
  ])('uses the serving-owner default when no handle was supplied: %j', async ({ org, handle }) => {
    const servingDid = org ? ORG : HUMAN;
    const expected = org ? 'artifact-jin' : 'ryan-jin';
    const response = await provision(request('agents/provision', {
      actingAs: org ? ORG : undefined,
      body: { servingDid, name: 'Free display name !!!', handle, harness: 'nanoclaw', placement: 'local', scopes: [] },
    }));
    expect(response.status).toBe(201);
    expect((await response.json()).provision).toMatchObject({
      handle: expected, displayName: 'Free display name !!!', servingDid, status: 'envelope_rendered',
    });
    const [agent] = await database.select().from(schema.identities).where(eq(schema.identities.handle, expected));
    expect(agent).toMatchObject({ name: 'Free display name !!!', subtype: 'agent' });
  });

  it.each([false, true])('rejects empty, missing-ending, malformed and overlong handles before minting (org=%s)', async org => {
    const prefix = org ? 'artifact-jin' : 'ryan-jin';
    const invalid = ['', 'ryan-artifact', 'unrelated',
      `${prefix}-${prefix}-x`, `${prefix}-`, `${prefix}x`, `${prefix}-!`, `${prefix}-${'x'.repeat(64)}`];
    for (const handle of invalid) {
      const response = await provision(request('agents/provision', {
        actingAs: org ? ORG : undefined,
        body: { servingDid: org ? ORG : HUMAN, name: 'Display name', handle, harness: 'nanoclaw', placement: 'local', scopes: [] },
      }));
      expect(response.status, handle).toBe(400);
    }
    expect(await database.select().from(schema.agentProvisions)).toEqual([]);
    expect(await database.select().from(schema.identities).where(eq(schema.identities.subtype, 'agent'))).toEqual([]);
  });

  it.each([false, true])('returns collision 409 without random suffixes and keeps display names independent (org=%s)', async org => {
    const prefix = org ? 'artifact-jin' : 'ryan-jin';
    const body = { servingDid: org ? ORG : HUMAN, name: 'First free-text name', harness: 'nanoclaw', placement: 'local', scopes: [] };
    const post = (fields = {}) => provision(request('agents/provision', {
      actingAs: org ? ORG : undefined, body: { ...body, ...fields },
    }));
    expect((await post()).status).toBe(201);
    const conflict = await post({ name: 'Entirely different name' });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'handle taken, add a suffix' });
    const suffixed = await post({ handle: 'ryan-artifact-jin', name: body.name });
    expect(suffixed.status).toBe(201);
    expect((await suffixed.json()).provision).toMatchObject({ handle: 'ryan-artifact-jin', displayName: body.name });
    const rows = await database.select().from(schema.agentProvisions);
    expect(rows.map(row => row.handle).sort()).toEqual([prefix, 'ryan-artifact-jin'].sort());
    expect(rows.every(row => row.displayName === body.name)).toBe(true);
  });
});

async function mintProvision(scopes = ['evidence:publish']) {
  const response = await provision(request('agents/provision', {
    actingAs: ORG,
    body: { servingDid: ORG, name: 'Org assistant', handle: 'org-agent-jin', harness: 'nanoclaw', placement: 'local', scopes },
  }));
  expect(response.status).toBe(201);
  const { provision: row } = await response.json();
  expect(row.status, JSON.stringify(row.steps)).toBe('envelope_rendered');
  expect(row).toMatchObject({ servingDid: ORG, delegatorDid: ORG });
  expect(row.agentDid).toMatch(/^did:imajin:/);
  return row as { agentDid: string; grantId: string | null };
}

async function membershipsFor(agentDid: string) {
  return (await pg.query(
    'SELECT * FROM auth.identity_members WHERE identity_did = $1 OR member_did = $1', [agentDid],
  )).rows;
}

async function execute(agentDid: string, capability: string) {
  const response = await introspect(new NextRequest('https://kernel.test/auth/api/internal/grants/introspect', {
    method: 'POST', headers: { 'x-internal-key': internalKey },
    body: JSON.stringify({ agentDid, capability, targetDid: ORG }),
  }));
  expect(response.status).toBe(200);
  return response.json();
}

describe('real organization provisioning (#3001 ruling a)', () => {
  it('provisions an exact org handle, lists its grant under the org, and rejects a taken handle', async () => {
    const body = { servingDid: ORG, name: 'Artifact Jin', handle: 'artifact-jin', harness: 'nanoclaw', placement: 'local', scopes: ['messages:write'] };
    const response = await provision(request('agents/provision', { actingAs: ORG, body }));
    const { provision: row } = await response.json();
    expect(row).toMatchObject({ handle: 'artifact-jin', status: 'envelope_rendered' });
    const listed = await listAgents(request('agents', { method: 'GET', actingAs: ORG }));
    expect((await listed.json()).agents).toEqual([expect.objectContaining({ did: row.agentDid, role: 'grant', hasLegacyMembership: false })]);
    const personal = await listAgents(request('agents', { method: 'GET' }));
    expect((await personal.json()).agents).toEqual([]);
    const conflict = await provision(request('agents/provision', { actingAs: ORG, body }));
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toBe('handle taken, add a suffix');
  });

  it('adopts a historical orphan through real org auth, original key proof, grant signing and org listing', async () => {
    const agentKeys = crypto.generateKeypair();
    const agentDid = didFromPublicKey(agentKeys.publicKey);
    await database.insert(schema.identities).values({ id: agentDid, scope: 'actor', subtype: 'agent', publicKey: agentKeys.publicKey, handle: 'artifact-jin' });
    const challengeResponse = await adoption(request('agents/adopt', { actingAs: ORG,
      body: { action: 'challenge', agentDid, capabilities: ['messages:write'] } }));
    expect(challengeResponse.status).toBe(200);
    const proof = await challengeResponse.json();
    const response = await adoption(request('agents/adopt', { actingAs: ORG, body: {
      action: 'adopt', challengeId: proof.challengeId, signature: crypto.signSync(proof.challenge, agentKeys.privateKey),
    } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ did: agentDid, publicKey: agentKeys.publicKey, grant: { delegatorDid: ORG } });
    expect(await membershipsFor(agentDid)).toEqual([]);
    const [agent] = await database.select().from(schema.identities).where(eq(schema.identities.id, agentDid));
    expect(agent).toMatchObject({ id: agentDid, publicKey: agentKeys.publicKey, handle: 'artifact-jin' });
    const proofs = await database.select().from(schema.attestations);
    expect(proofs.map(row => row.type).sort()).toEqual(['agent.adopted', 'delegation.grant.issued']);
    for (const audit of proofs) {
      expect(crypto.verifySync(audit.signature, canonicalize({
        subject_did: audit.subjectDid, type: audit.type, context_id: audit.contextId,
        context_type: audit.contextType, payload: audit.payload, issued_at: audit.issuedAt.getTime(),
      }), nodeKeys.publicKey)).toBe(true);
    }
    const list = await listAgents(request('agents', { method: 'GET', actingAs: ORG }));
    expect((await list.json()).agents).toEqual([expect.objectContaining({ did: agentDid, role: 'grant', hasLegacyMembership: false })]);
  });

  it.each(['member', 'auth-excluded', 'removed'])('refuses adoption by a live %s org controller', async boundary => {
    await database.update(schema.identityMembers).set({
      ...(boundary === 'member' ? { role: 'member' } : {}),
      ...(boundary === 'auth-excluded' ? { allowedServices: ['pay'] } : {}),
      ...(boundary === 'removed' ? { removedAt: new Date() } : {}),
    }).where(eq(schema.identityMembers.memberDid, HUMAN));
    const response = await adoption(request('agents/adopt', { actingAs: ORG,
      body: { action: 'challenge', agentDid: 'did:imajin:historical', capabilities: ['messages:write'] } }));
    expect(response.status).toBe(403);
    expect(await database.select().from(schema.challenges)).toEqual([]);
  });
  it.each(['business', 'community', 'family'])('mints a stored %s serving identity with zero agent memberships', async scope => {
    await database.update(schema.identities).set({ scope }).where(eq(schema.identities.id, ORG));
    const { agentDid, grantId } = await mintProvision();
    expect(await membershipsFor(agentDid)).toEqual([]);
    const [grant] = await database.select().from(schema.delegationGrants);
    expect(grant).toMatchObject({ id: grantId, delegatorDid: ORG, agentDid });
    const [event] = await database.select().from(schema.delegationGrantEvents);
    expect(event).toMatchObject({ grantId, actorDid: HUMAN, event: 'issued' });
    const [audit] = await database.select().from(schema.attestations).where(eq(schema.attestations.type, 'delegation.grant.issued'));
    expect(audit).toMatchObject({
      issuerDid: NODE, subjectDid: ORG, type: 'delegation.grant.issued',
      payload: { grantId, delegatorDid: ORG, actorDid: HUMAN, event: 'issued' },
    });
    const message = canonicalize({
      subject_did: audit.subjectDid, type: audit.type, context_id: audit.contextId,
      context_type: audit.contextType, payload: audit.payload, issued_at: audit.issuedAt.getTime(),
    });
    expect(crypto.verifySync(audit.signature, message, nodeKeys.publicKey)).toBe(true);
  });

  it('permits only granted onBehalfOf scope, never org act-as, and never falls back after revoke', async () => {
    const { agentDid, grantId } = await mintProvision();
    expect(await execute(agentDid, 'evidence:publish')).toMatchObject({ authorized: true, grantId, delegatorDid: ORG });
    expect(await authorizeEvidencePublisher(agentDid, ORG)).toEqual({ authorized: true, grantId });
    expect(await execute(agentDid, 'messages:write')).toMatchObject({ authorized: false });
    // Provision grants deliberately target all audiences. Claiming a different
    // onBehalfOf principal is instead checked by the principal-bound publisher.
    expect(await authorizeEvidencePublisher(agentDid, OTHER_ORG)).toEqual({ authorized: false });
    expect(await resolveAgentAuthority(agentDid, ORG)).toMatchObject({ allowed: true, via: 'grant' });
    expect(await validateActingAs(agentDid, ORG, 'auth')).toEqual({ valid: false });
    const controllerResponse = await controller(request('groups/check', {
      method: 'GET', actor: internalKey,
    }), { params: Promise.resolve({ groupDid: ORG, controllerDid: agentDid }) });
    expect(controllerResponse.status).toBe(200);
    expect(await controllerResponse.json()).toEqual({ valid: false });
    const impersonation = await requireAuth(request('agents', { actor: agentDid, actingAs: ORG }), { service: 'auth' });
    expect(impersonation).toMatchObject({ status: 403 });
    expect(await requireAuth(request('agents', { actor: agentDid, actingFor: ORG }))).toHaveProperty('identity.actingFor', ORG);
    expect(await requireAuth(request('agents', { actor: agentDid, actingFor: OTHER_ORG }))).toMatchObject({ status: 403 });

    expect(await revokeGrant({ grantId: grantId!, requestedBy: ORG, actorDid: HUMAN })).toEqual({ revoked: true });
    expect(await execute(agentDid, 'evidence:publish')).toMatchObject({ authorized: false });
    expect(await authorizeEvidencePublisher(agentDid, ORG)).toEqual({ authorized: false });
    expect(await resolveAgentAuthority(agentDid, ORG)).toEqual({ allowed: false, via: 'none' });
    expect(await requireAuth(request('agents', { actor: agentDid, actingFor: ORG }))).toMatchObject({ status: 403 });
    vi.stubEnv('AGENT_AUTHORITY_MODE', 'membership-only');
    expect(await resolveAgentAuthority(agentDid, ORG)).toEqual({ allowed: false, via: 'none' });
    vi.stubEnv('AUTH_INTERNAL_API_KEY', '');
    expect(await requireAuth(request('agents', { actor: agentDid, actingFor: ORG }))).toMatchObject({ status: 403 });
    expect(await membershipsFor(agentDid)).toEqual([]);
  });

  it('does not grant org authority when provisioning without scopes', async () => {
    const { agentDid, grantId } = await mintProvision([]);
    expect(grantId).toBeNull();
    expect(await membershipsFor(agentDid)).toEqual([]);
    expect(await resolveAgentAuthority(agentDid, ORG)).toEqual({ allowed: false, via: 'none' });
    expect(await validateActingAs(agentDid, ORG)).toEqual({ valid: false });
  });

  it('refuses direct org minting using stored org scope, ignoring a client personal-scope flag', async () => {
    const response = await createAgent(request('agents', {
      actingAs: ORG, body: { handle: 'direct-org-agent-jin', scope: 'actor', isOrganization: false },
    }));
    expect(response.status).toBe(403);
    expect((await response.json()).error).toContain('Provision agent');
    expect(await database.select().from(schema.identities).where(eq(schema.identities.handle, 'direct-org-agent-jin'))).toEqual([]);
  });

  it('preserves both legacy personal-agent rows through the real provision POST', async () => {
    const response = await provision(request('agents/provision', {
      body: { servingDid: HUMAN, name: 'Personal assistant', handle: 'personal-agent-jin', harness: 'nanoclaw', placement: 'local', scopes: [] },
    }));
    expect(response.status).toBe(201);
    const { provision: row } = await response.json();
    expect(row.status).toBe('envelope_rendered');
    expect(await membershipsFor(row.agentDid)).toEqual(expect.arrayContaining([
      expect.objectContaining({ identity_did: row.agentDid, member_did: HUMAN, role: 'owner' }),
      expect.objectContaining({ identity_did: HUMAN, member_did: row.agentDid, role: 'agent' }),
    ]));
    expect(await membershipsFor(row.agentDid)).toHaveLength(2);
  });
});

async function appToken(agent: { did: string; keypair: { privateKey: string } }, overrides: Record<string, unknown> = {}) {
  const nonce = crypto.generateKeypair().publicKey;
  const timestamp = new Date().toISOString();
  const selected = overrides.github as { grantId: string; ownerDid: string; audienceDid: string } | undefined;
  const challenge = selected ? JSON.stringify(['github-agent-token:v1', agent.did, agent.did, nonce, timestamp,
    overrides.scope ?? null, overrides.aud ?? null, selected.grantId, selected.ownerDid, selected.audienceDid])
    : `${agent.did}:${agent.did}:${nonce}:${timestamp}`;
  const signature = crypto.signSync(challenge, agent.keypair.privateKey);
  // JWT uses PKCS#8; attestation signing uses the same node key's raw seed.
  vi.stubEnv('AUTH_PRIVATE_KEY', `302e020100300506032b657004220420${nodeKeys.privateKey}`);
  return mintToken(request('apps/token', { body: {
    appDid: agent.did, principalDid: agent.did, nonce, timestamp, signature, ...overrides,
  } }));
}

async function mintRegisteredAgent(org = false) {
  if (!org) {
    const response = await createAgent(request('agents', { body: { handle: 'personal-token-agent-jin' } }));
    expect(response.status).toBe(201);
    return response.json();
  }
  await database.insert(schema.agentProvisions).values({
    id: 'app-test-provision', servingDid: ORG, delegatorDid: ORG,
    handle: 'org-token-agent-jin', displayName: 'Org token agent', harness: 'openclaw',
    placement: 'local', scopes: [], model: {},
  });
  return mintAgentIdentity({ handle: 'org-token-agent-jin', actingDid: ORG, provisionId: 'app-test-provision' });
}

describe('agent app registration and token mint (#3294)', () => {
  it.each([false, true])('mints and uses a real credential-bound GitHub JWT, org installation=%s', async org => {
    const agent = await mintRegisteredAgent(org);
    if (org) await database.update(schema.agentProvisions).set({ employeeDid: HUMAN, bindingStatus: 'accepted' })
      .where(eq(schema.agentProvisions.agentDid, agent.did));
    const ownerDid = org ? ORG : HUMAN;
    const audienceDid = org ? 'did:imajin:github-installation:work' : 'did:imajin:github-connection:primary';
    const issued = await issueGrant({ delegatorDid: ownerDid, actorDid: HUMAN, agentDid: agent.did,
      capabilities: ['github:read'], audience: { type: 'dids', values: [audienceDid] }, ttlMs: 180_000 });
    expect(issued).toHaveProperty('grant');
    if (!('grant' in issued)) throw new Error('fixture grant unavailable');
    const github = { grantId: issued.grant.grantId, ownerDid, audienceDid };
    const response = await appToken(agent, { scope: 'github:read', github });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.scopes).toEqual(['github:read']);
    expect(body.expiresIn).toBeLessThanOrEqual(180);
    expect(await verifyAppToken(body.token)).toMatchObject({
      sub: agent.did, azp: agent.did, scope: 'github:read', githubGrant: github,
    });
    const proxyRequest = new Request('https://kernel.test/github/api/proxy/user', {
      headers: { authorization: `Bearer ${body.token}` },
    });
    expect(await gitAuthority(proxyRequest)).toMatchObject({ ownerDid, grantId: github.grantId });
    await revokeGrant({ grantId: github.grantId, requestedBy: ownerDid, actorDid: HUMAN });
    expect(await gitAuthority(proxyRequest)).toBe(403);
    const denied = await appToken(agent, { scope: 'github:read', github });
    expect(await denied.json()).toEqual({ error: 'github_grant_revoked' });
  });

  it.each([false, true])('upgrades automatic declarations idempotently without changing explicit consent (org=%s)', async org => {
    const agent = await mintRegisteredAgent(org);
    await database.update(registrySchema.registryApps).set({ requestedScopes: ['infer:completions', 'infer:usage-read'] });
    await database.update(schema.attestations).set({ payload: { scopes: ['infer:completions'], explicit: true } })
      .where(eq(schema.attestations.type, 'app.authorized'));
    const before = await database.select().from(schema.attestations).where(eq(schema.attestations.type, 'app.authorized'));
    await backfillAgentApps(nodeKeys.privateKey);
    await backfillAgentApps(nodeKeys.privateKey);
    expect(await database.select().from(schema.attestations).where(eq(schema.attestations.type, 'app.authorized'))).toEqual(before);
    const [app] = await database.select().from(registrySchema.registryApps);
    expect(app.requestedScopes).toEqual(expect.arrayContaining(['github:read', 'github:write']));
    const updates = await database.select().from(schema.attestations).where(eq(schema.attestations.type, 'registry.app.updated'));
    expect(updates).toHaveLength(1);
    expect(updates[0].subjectDid).toBe(agent.did);
    expect(crypto.verifySync(updates[0].signature, canonicalize({
      subject_did: updates[0].subjectDid, type: updates[0].type, context_id: updates[0].contextId,
      context_type: updates[0].contextType, payload: updates[0].payload, issued_at: updates[0].issuedAt.getTime(),
    }), nodeKeys.publicKey)).toBe(true);
  });
  it.each([false, true])('mints a real scoped JWT immediately, with owner-correct provenance (org=%s)', async org => {
    const agent = await mintRegisteredAgent(org);
    const [app] = await database.select().from(registrySchema.registryApps);
    expect(app).toMatchObject({
      appDid: agent.did, publicKey: agent.keypair.publicKey, ownerDid: org ? ORG : HUMAN,
      visibility: 'internal', signInAudience: 'members', requestedScopes: AGENT_APP_SCOPES,
      callbackUrl: AGENT_CALLBACK_URL, redirectUris: [AGENT_CALLBACK_URL],
      allowedRedirectHosts: [new URL(AGENT_CALLBACK_URL).origin],
    });
    const [grant] = await database.select().from(schema.attestations).where(eq(schema.attestations.type, 'app.authorized'));
    expect(grant).toMatchObject({
      issuerDid: agent.did, subjectDid: agent.did, delegatorDid: org ? ORG : HUMAN,
      payload: { scopes: AGENT_APP_SCOPES, delegatorDid: org ? ORG : HUMAN },
    });
    expect(crypto.verifySync(grant.signature, canonicalize({
      subject_did: grant.subjectDid, type: grant.type, context_id: grant.contextId,
      context_type: grant.contextType, payload: grant.payload, issued_at: grant.issuedAt.getTime(),
    }), agent.keypair.publicKey)).toBe(true);
    const response = await appToken(agent);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(await verifyAppToken(body.token)).toMatchObject({
      sub: agent.did, azp: agent.did, scope: 'infer:completions infer:usage-read', attestationId: grant.id,
    });
    expect(body.scopes).toEqual(['infer:completions', 'infer:usage-read']);
    fixture.models.mockResolvedValue([{
      modelId: 'agent-fixture-model', connector: 'local', credentialDid: agent.did, picked: true,
    }]);
    const discovered = await usableModels(new NextRequest('https://kernel.test/infer/v1/models/usable', {
      headers: { authorization: `Bearer ${body.token}` },
    }));
    expect(discovered.status).toBe(200);
    expect((await discovered.json()).data).toEqual([
      expect.objectContaining({ id: 'agent-fixture-model', imajin: expect.objectContaining({ credentialDid: agent.did }) }),
    ]);
    expect(fixture.models).toHaveBeenCalledWith(expect.objectContaining({ ownerDid: agent.did, appDid: agent.did }));
    const card = (await listRegisteredApps()).find(row => row.appDid === agent.did);
    expect(card).toMatchObject({ status: 'active', liveConsents: 1, consentingPrincipals: 1 });
  });

  it.each([
    ['invalid signature', { signature: '00'.repeat(64) }, 401],
    ['ungranted scope', { scope: 'wallet:write' }, 403],
    ['wrong principal', { principalDid: HUMAN }, 401],
  ] as const)('refuses %s', async (_label, overrides, status) => {
    const agent = await mintRegisteredAgent();
    expect((await appToken(agent, overrides)).status).toBe(status);
  });

  it('does not mint from a revoked self-grant', async () => {
    const agent = await mintRegisteredAgent();
    await database.update(schema.attestations).set({ revokedAt: new Date() })
      .where(eq(schema.attestations.type, 'app.authorized'));
    const response = await appToken(agent);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'no_live_grant' });
  });

  it('rolls back identity, app, grant, and projection when self-grant persistence fails', async () => {
    await pg.exec("ALTER TABLE auth.attestations ADD CONSTRAINT injected_app_failure CHECK (type <> 'app.authorized')");
    try {
      const response = await createAgent(request('agents', { body: { handle: 'rollback-agent-jin' } }));
      expect(response.status).toBe(500);
      expect(await database.select().from(registrySchema.registryApps)).toEqual([]);
      expect(await database.select().from(schema.attestations)).toEqual([]);
      expect(await database.select().from(schema.channelLinks)).toEqual([]);
      expect(await database.select().from(schema.identities).where(eq(schema.identities.handle, 'rollback-agent-jin'))).toEqual([]);
    } finally {
      await pg.exec('ALTER TABLE auth.attestations DROP CONSTRAINT injected_app_failure');
    }
  });

  it.each([false, true])('backfills twice without duplicates and preserves ownership (org=%s)', async org => {
    const keys = crypto.generateKeypair();
    const did = didFromPublicKey(keys.publicKey);
    await database.insert(schema.identities).values({
      id: did, publicKey: keys.publicKey, scope: 'actor', subtype: 'agent', handle: 'historical-agent',
    });
    if (org) {
      await database.insert(schema.agentProvisions).values({
        id: 'historical-provision', agentDid: did, servingDid: ORG, delegatorDid: ORG,
        handle: 'historical-agent', displayName: 'Historical', harness: 'openclaw', placement: 'local', scopes: [], model: {},
      });
    } else {
      await database.insert(schema.identityMembers).values({ identityDid: did, memberDid: HUMAN, role: 'owner' });
    }
    expect(await backfillAgentApps(nodeKeys.privateKey)).toContainEqual({ agentDid: did, status: 'registered' });
    const before = await database.select().from(schema.attestations);
    expect(await backfillAgentApps(nodeKeys.privateKey)).toContainEqual({
      agentDid: did, status: 'skipped', reason: 'already-registered',
    });
    expect(await database.select().from(schema.attestations)).toEqual(before);
    expect(await database.select().from(registrySchema.registryApps)).toEqual([
      expect.objectContaining({ appDid: did, ownerDid: org ? ORG : HUMAN }),
    ]);
    expect((await appToken({ did, keypair: keys })).status).toBe(200);
  });

  it('preserves hand registration and plugin self-grant without mutating scopes or projection', async () => {
    const agent = await mintRegisteredAgent();
    await database.update(registrySchema.registryApps).set({ name: 'Hand registration', callbackUrl: 'https://manual.invalid/cb' });
    await database.update(schema.attestations).set({ payload: { scopes: ['profile:read'], plugin: true } })
      .where(eq(schema.attestations.type, 'app.authorized'));
    const before = {
      apps: await database.select().from(registrySchema.registryApps),
      grants: await database.select().from(schema.attestations),
      links: await database.select().from(schema.channelLinks),
    };
    await backfillAgentApps(nodeKeys.privateKey);
    expect(await database.select().from(registrySchema.registryApps)).toEqual(before.apps);
    expect(await database.select().from(schema.attestations)).toEqual(before.grants);
    expect(await database.select().from(schema.channelLinks)).toEqual(before.links);
    expect(before.apps[0].appDid).toBe(agent.did);
  });

  it('does not resurrect withdrawn consent or rewrite a hand-made registration', async () => {
    const agent = await mintRegisteredAgent(true);
    await database.update(registrySchema.registryApps).set({
      name: 'Hand registration', callbackUrl: 'https://manual.invalid/callback',
      requestedScopes: ['infer:completions'], visibility: 'internal',
    });
    await database.update(schema.attestations).set({ revokedAt: new Date() })
      .where(eq(schema.attestations.type, 'app.authorized'));
    const before = await database.select().from(registrySchema.registryApps);
    await backfillAgentApps(nodeKeys.privateKey);
    expect(await database.select().from(registrySchema.registryApps)).toEqual(before);
    const grants = await database.select().from(schema.attestations).where(eq(schema.attestations.type, 'app.authorized'));
    expect(grants).toHaveLength(1);
    expect(grants.every(grant => !!grant.revokedAt)).toBe(true);
    const response = await appToken(agent);
    expect(response.status).toBe(403);
  });

  it('uses the recorded org adoption instead of inventing personal ownership', async () => {
    const keys = crypto.generateKeypair();
    const agentDid = didFromPublicKey(keys.publicKey);
    await database.insert(schema.identities).values({ id: agentDid, publicKey: keys.publicKey, scope: 'actor', subtype: 'agent' });
    await database.insert(schema.attestations).values({
      id: 'adopted-agent', issuerDid: NODE, subjectDid: agentDid, type: 'agent.adopted',
      payload: { orgDid: ORG }, signature: 'historical-proof',
    });
    await backfillAgentApps(nodeKeys.privateKey);
    const [app] = await database.select().from(registrySchema.registryApps);
    expect(app.ownerDid).toBe(ORG);
    const [grant] = await database.select().from(schema.attestations).where(eq(schema.attestations.type, 'app.authorized'));
    expect(grant).toMatchObject({ issuerDid: agentDid, subjectDid: agentDid, delegatorDid: ORG });
    expect(crypto.verifySync(grant.signature, canonicalize({
      subject_did: grant.subjectDid, type: grant.type, context_id: grant.contextId,
      context_type: grant.contextType, payload: grant.payload, issued_at: grant.issuedAt.getTime(),
    }), nodeKeys.publicKey)).toBe(true);
  });

  it.each(['suspended-agent', 'invalid-agent-key', 'registry-key-mismatch', 'inactive-app'])(
    'skips %s without granting new authority', async reason => {
      const agent = await mintRegisteredAgent();
      await database.update(schema.attestations).set({ revokedAt: new Date() })
        .where(eq(schema.attestations.type, 'app.authorized'));
      if (reason === 'suspended-agent') await database.update(schema.identities).set({ suspendedAt: new Date() })
        .where(eq(schema.identities.id, agent.did));
      if (reason === 'invalid-agent-key') await database.update(schema.identities).set({ publicKey: 'legacy-agent-key' })
        .where(eq(schema.identities.id, agent.did));
      if (reason === 'registry-key-mismatch') await database.update(registrySchema.registryApps)
        .set({ publicKey: crypto.generateKeypair().publicKey });
      if (reason === 'inactive-app') await database.update(registrySchema.registryApps).set({ status: 'revoked' });
      const before = await database.select().from(schema.attestations);
      expect(await backfillAgentApps(nodeKeys.privateKey)).toEqual([{ agentDid: agent.did, status: 'skipped', reason }]);
      expect(await database.select().from(schema.attestations)).toEqual(before);
    });

  it('does not register humans or ambiguous agent owners', async () => {
    const keys = crypto.generateKeypair();
    const agentDid = didFromPublicKey(keys.publicKey);
    await database.insert(schema.identities).values({ id: agentDid, publicKey: keys.publicKey, scope: 'actor', subtype: 'agent' });
    await database.insert(schema.identityMembers).values([
      { identityDid: agentDid, memberDid: HUMAN, role: 'owner' },
      { identityDid: agentDid, memberDid: ORG, role: 'owner' },
    ]);
    expect(await backfillAgentApps(nodeKeys.privateKey)).toEqual([
      { agentDid, status: 'skipped', reason: 'ambiguous-or-missing-owner' },
    ]);
    expect(await database.select().from(registrySchema.registryApps)).toEqual([]);
  });

  it('skips an ownerless historical agent instead of attributing it to the operator', async () => {
    const keys = crypto.generateKeypair();
    const agentDid = didFromPublicKey(keys.publicKey);
    await database.insert(schema.identities).values({ id: agentDid, publicKey: keys.publicKey, scope: 'actor', subtype: 'agent' });
    expect(await backfillAgentApps(nodeKeys.privateKey)).toEqual([
      { agentDid, status: 'skipped', reason: 'ambiguous-or-missing-owner' },
    ]);
    expect(await database.select().from(registrySchema.registryApps)).toEqual([]);
  });
});
