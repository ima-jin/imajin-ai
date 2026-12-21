import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq, is, isNull, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { NextRequest } from 'next/server';
import { canonicalize, crypto } from '@imajin/auth';
import * as schema from '@/src/db/schemas/auth';
import * as registry from '@/src/db/schemas/registry';
import * as oauth from '@/src/db/schemas/oauth';
import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import SwaggerParser from '@apidevtools/swagger-parser';

const h = vi.hoisted(() => ({ db: null as unknown, auth: vi.fn() }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), ...await import('@/src/db/schemas/registry'),
  ...await import('@/src/db/schemas/oauth'),
  get db() { return h.db; },
}));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(), requireAuth: h.auth,
}));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: async () => 'did:imajin:claim-node' }));
vi.mock('@imajin/bus', () => ({ publish: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import { POST } from '@/app/auth/api/agents/claim/route';
import { POST as bind } from '@/app/auth/api/agents/owner-binding/route';
import { POST as mint } from '@/app/auth/api/apps/token/route';
import { claimSelfOwnedAgent } from '../agent-owner-claim';
import { ownerBindingContent } from '../agent-owner-binding-contract';
import { countersignedMessage } from '@/src/lib/notify/operator-countersign-fields';
import { resolveStoredAgentOwner } from '../agent-owner';
import { requirePersonalChannelOwner } from '../channel-speaker';
import { revokeAgent } from '../agent-lifecycle';
import { listBrokerAgents } from '@/src/lib/connections/agent-connections';
import { backfillAgentApps } from '../agent-app';
import { verifyAppToken } from '../jwt';
import { didFromPublicKey } from '../crypto';
import { _resetSealingCache } from '@/src/lib/vault/sealing';

const humanKeys = crypto.generateKeypair();
const agentKeys = crypto.generateKeypair();
const nodeKeys = crypto.generateKeypair();
const HUMAN = 'did:imajin:claim-human';
const OTHER = 'did:imajin:claim-other';
const ORG = 'did:imajin:claim-org';
const AGENT = didFromPublicKey(agentKeys.publicKey);
const pg = new PGlite();
const database = drizzle(pg);
const tables = [schema.identities, schema.identityMembers, schema.challenges, schema.agentProvisions,
  schema.attestations, schema.delegationGrants, schema.channelLinks, schema.tokens,
  registry.registryApps, oauth.oauthRefreshTokens, oauth.appAuthorizationUsage];

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
function createTable(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const columns = config.columns.map(column => {
    const value = is(column.default, SQL) ? dialect.sqlToQuery(column.default).sql
      : `'${String(typeof column.default === 'object' ? JSON.stringify(column.default) : column.default).replaceAll("'", "''")}'`;
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`
      + `${column.default === undefined ? '' : ` DEFAULT ${value}`}`;
  });
  return `CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(',')})`;
}
beforeAll(async () => {
  await pg.waitReady;
  h.db = database;
  await pg.exec('CREATE SCHEMA auth; CREATE SCHEMA registry;');
  for (const table of tables) await pg.exec(createTable(table));
  await pg.exec(`CREATE UNIQUE INDEX app_did_unique ON registry.apps(app_did);
    CREATE UNIQUE INDEX channel_pair ON auth.channel_links(channel, channel_uid, app_did);`);
});
beforeEach(async () => {
  for (const table of tables) {
    const config = getTableConfig(table);
    await pg.exec(`TRUNCATE "${config.schema}"."${config.name}"`);
  }
  vi.stubEnv('AUTH_PRIVATE_KEY', nodeKeys.privateKey);
  _resetSealingCache();
  await database.insert(schema.identities).values([
    { id: HUMAN, scope: 'actor', subtype: 'human', publicKey: humanKeys.publicKey },
    { id: OTHER, scope: 'actor', subtype: 'human', publicKey: crypto.generateKeypair().publicKey },
    { id: ORG, scope: 'business', publicKey: crypto.generateKeypair().publicKey },
    { id: AGENT, scope: 'actor', subtype: 'presence', publicKey: agentKeys.publicKey, handle: 'legacy-presence' },
  ]);
  await database.insert(schema.identityMembers).values([
    { identityDid: AGENT, memberDid: AGENT, role: 'owner' },
    { identityDid: ORG, memberDid: HUMAN, role: 'owner', allowedServices: ['auth'] },
  ]);
  session();
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); _resetSealingCache(); });
afterAll(async () => { await pg.close(); });
function session(org = false, extra = {}) {
  h.auth.mockResolvedValue({ identity: {
    id: HUMAN, scope: 'actor', subtype: 'human', ...(org ? { actingAs: ORG, actingAsRole: 'owner' } : {}), ...extra,
  } });
}
function request(body: unknown) {
  return new Request('https://kernel.test/auth/api/agents/claim', { method: 'POST', body: JSON.stringify(body) });
}
async function challenge() {
  const response = await POST(request({ action: 'challenge', agentDid: AGENT }));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  return response.json();
}
async function signed() {
  const issued = await challenge();
  return { action: 'claim', challengeId: issued.challengeId,
    humanSignature: crypto.signSync(issued.message, humanKeys.privateKey),
    agentSignature: crypto.signSync(issued.message, agentKeys.privateKey) };
}
async function unchanged() {
  expect(await database.select().from(schema.attestations)).toEqual([]);
  expect(await database.select().from(schema.identityMembers).where(and(
    eq(schema.identityMembers.identityDid, AGENT), isNull(schema.identityMembers.removedAt),
  ))).toEqual([expect.objectContaining({ memberDid: AGENT, role: 'owner' })]);
  expect((await database.select().from(schema.challenges)).every(row => !row.usedAt)).toBe(true);
}
async function bindClaim(ownerDid: string) {
  const decidedAt = new Date().toISOString();
  const contentHash = ownerBindingContent({ action: 'bind', agentDid: AGENT, ownerDid, harness: 'openclaw' });
  return bind(request({ action: 'bind', agentDid: AGENT, harness: 'openclaw', decidedAt,
    operatorSignature: { keyId: humanKeys.publicKey, alg: 'ed25519',
      sig: crypto.signSync(countersignedMessage({ contentHash, decision: 'approve', decidedAt }), humanKeys.privateKey) } }));
}
async function mintSelf() {
  const nonce = crypto.generateKeypair().publicKey;
  const timestamp = new Date().toISOString();
  const previous = process.env.AUTH_PRIVATE_KEY;
  // JWT's development fixture uses its ephemeral PKCS8 pair; audit signing uses the seed.
  vi.stubEnv('AUTH_PRIVATE_KEY', '');
  try {
    return await mint(new NextRequest('https://kernel.test/auth/api/apps/token', {
      method: 'POST', body: JSON.stringify({ appDid: AGENT, principalDid: AGENT, scope: 'infer:completions', nonce, timestamp,
        signature: crypto.signSync(`${AGENT}:${AGENT}:${nonce}:${timestamp}`, agentKeys.privateKey) }),
    }));
  } finally { vi.stubEnv('AUTH_PRIVATE_KEY', previous); }
}

describe('one audited membership claim, no new instance chain', () => {
  it.each([
    ['presence', '2026-02-27'], ['agent', '2026-08-12'], ['agent', '2026-10-30'],
  ])('supports census shape %s created %s, then bind, broker and lifecycle', async (subtype, date) => {
    await database.update(schema.identities).set({ subtype, createdAt: new Date(date) }).where(eq(schema.identities.id, AGENT));
    const before = (await database.select().from(schema.identities).where(eq(schema.identities.id, AGENT)))[0];
    await expect(requirePersonalChannelOwner(AGENT, HUMAN)).rejects.toMatchObject({ status: 403 });
    const response = await POST(request(await signed()));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ agentDid: AGENT, ownerDid: HUMAN, state: 'claimed', attestationId: expect.any(String) });
    expect((await database.select().from(schema.identities).where(eq(schema.identities.id, AGENT)))[0]).toEqual(before);
    const memberships = await database.select().from(schema.identityMembers).where(eq(schema.identityMembers.identityDid, AGENT));
    expect(memberships).toContainEqual(expect.objectContaining({ memberDid: AGENT, role: 'owner', removedAt: expect.any(Date) }));
    expect(memberships).toContainEqual(expect.objectContaining({ memberDid: HUMAN, role: 'owner', removedAt: null, addedVia: 'claim' }));
    const [audit] = await database.select().from(schema.attestations);
    expect(audit).toMatchObject({ type: 'identity.owner.transferred', attestationStatus: null, subjectDid: AGENT,
      payload: { from: AGENT, to: HUMAN, actorDid: HUMAN, previousOwnerMembership: { memberDid: AGENT, removedAt: null } } });
    const payload = audit.payload as { proof: { message: string; humanSignature: string; agentSignature: string } };
    expect(crypto.verifySync(payload.proof.humanSignature, payload.proof.message, humanKeys.publicKey)).toBe(true);
    expect(crypto.verifySync(payload.proof.agentSignature, payload.proof.message, agentKeys.publicKey)).toBe(true);
    expect(crypto.verifySync(audit.signature, canonicalize({
      subject_did: AGENT, type: audit.type, context_id: audit.contextId, context_type: audit.contextType,
      payload: audit.payload, issued_at: audit.issuedAt.getTime(),
    }), nodeKeys.publicKey)).toBe(true);
    expect(await resolveStoredAgentOwner(AGENT)).toBeNull();
    await expect(requirePersonalChannelOwner(AGENT, HUMAN)).rejects.toMatchObject({ status: 403 });
    const broker = await database.transaction(tx => listBrokerAgents(HUMAN, tx as never));
    expect(broker).toContainEqual(expect.objectContaining({ did: AGENT }));
    expect((await bindClaim(HUMAN)).status).toBe(200);
    expect(await resolveStoredAgentOwner(AGENT)).toEqual({ ownerDid: HUMAN, employeeDid: null });
    // Claim alone never grants inference. Existing assignment is still required.
    await expect(requirePersonalChannelOwner(AGENT, HUMAN)).rejects.toMatchObject({ status: 403 });
    await database.insert(schema.identityMembers).values({ identityDid: HUMAN, memberDid: AGENT, role: 'agent', allowedServices: ['infer'] });
    await requirePersonalChannelOwner(AGENT, HUMAN);
    await expect(revokeAgent(AGENT, OTHER)).rejects.toMatchObject({ status: 404 });
    await expect(revokeAgent(AGENT, HUMAN)).resolves.toMatchObject({ revoked: true });
    expect((await database.select().from(schema.attestations)).some(row => row.id === audit.id)).toBe(true);
  });
  it.each([false, true])('presence with no provision registers and mints its own app+jwt after claim (org=%s)', async org => {
    session(org);
    const ownerDid = org ? ORG : HUMAN;
    expect((await POST(request(await signed()))).status).toBe(200);
    expect(await database.select().from(schema.agentProvisions)).toEqual([]);
    expect(await backfillAgentApps(nodeKeys.privateKey)).toEqual([{ agentDid: AGENT, status: 'registered' }]);
    const [app] = await database.select().from(registry.registryApps);
    expect(app).toMatchObject({ appDid: AGENT, publicKey: agentKeys.publicKey, ownerDid, visibility: 'internal' });
    const response = await mintSelf();
    expect(response.status).toBe(200);
    expect(await verifyAppToken((await response.json()).token)).toMatchObject({ sub: AGENT, azp: AGENT, scope: 'infer:completions' });
    expect((await bindClaim(ownerDid)).status).toBe(200);
  });
  it('keeps an already-registered presence app and self-consent mint working without rewriting their history', async () => {
    await backfillAgentApps(nodeKeys.privateKey);
    const apps = await database.select().from(registry.registryApps);
    const history = await database.select().from(schema.attestations);
    expect((await mintSelf()).status).toBe(200);
    expect((await POST(request(await signed()))).status).toBe(200);
    await backfillAgentApps(nodeKeys.privateKey);
    expect(await database.select().from(registry.registryApps)).toEqual(apps);
    expect(await database.select().from(schema.attestations)).toEqual(expect.arrayContaining(history));
    expect((await mintSelf()).status).toBe(200);
  });
  it.each([null, ['auth']])('retains prior removed recipient membership and its snapshot: %j', async allowedServices => {
    await database.insert(schema.identityMembers).values({ identityDid: AGENT, memberDid: HUMAN, role: 'member', addedAt: null, removedAt: new Date(), allowedServices });
    expect((await POST(request(await signed()))).status).toBe(200);
    const [audit] = await database.select().from(schema.attestations);
    expect(audit.payload).toMatchObject({ previousRecipientMembership: { role: 'member', addedAt: null, removedAt: expect.any(String), allowedServices } });
  });
  it('serializes competing fresh challenges and rejects replay without another audit', async () => {
    const first = await signed();
    const second = await signed();
    const results = await Promise.all([POST(request(first)), POST(request(second))]);
    expect(results.map(row => row.status).sort()).toEqual([200, 409]);
    const used = results[0].status === 200 ? first : second;
    expect((await POST(request(used))).status).toBe(403);
    expect(await database.select().from(schema.attestations)).toHaveLength(1);
    expect((await POST(request({ action: 'challenge', agentDid: AGENT }))).status).toBe(409);
  });
  it('rolls all membership changes back if durable audit persistence fails', async () => {
    const input = await signed();
    await pg.exec("ALTER TABLE auth.attestations ADD CONSTRAINT reject_claim CHECK (type <> 'identity.owner.transferred')");
    try {
      expect((await POST(request(input))).status).toBe(503);
      await unchanged();
    } finally { await pg.exec('ALTER TABLE auth.attestations DROP CONSTRAINT reject_claim'); }
  });
});

describe('fail-closed claim boundaries', () => {
  it.each(['humanSignature', 'agentSignature'])('refuses another key signing the correct message: %s', async field => {
    const issued = await challenge();
    const input = { action: 'claim', challengeId: issued.challengeId,
      humanSignature: crypto.signSync(issued.message, humanKeys.privateKey),
      agentSignature: crypto.signSync(issued.message, agentKeys.privateKey),
      [field]: crypto.signSync(issued.message, crypto.generateKeypair().privateKey) };
    expect((await POST(request(input))).status).toBe(403);
    await unchanged();
  });
  it.each(['humanSignature', 'agentSignature'])('requires %s and refuses malformed/wrong signatures', async field => {
    const input = await signed();
    for (const value of [undefined, null, 1, '', 'not-hex', 'ab'.repeat(63), 'ab'.repeat(65)]) {
      expect((await POST(request({ ...input, [field]: value }))).status).toBe(400);
    }
    expect((await POST(request({ ...input, [field]: crypto.signSync('other message', crypto.generateKeypair().privateKey) }))).status).toBe(403);
    await unchanged();
  });
  it.each([HUMAN, AGENT])('refuses the formerly-current key after rotation: %s', async did => {
    const input = await signed();
    await database.update(schema.identities).set({ publicKey: crypto.generateKeypair().publicKey }).where(eq(schema.identities.id, did));
    expect((await POST(request(input))).status).toBe(403);
    await unchanged();
  });
  it.each(['other-human', 'other-owner', 'org-to-personal', 'purpose', 'target', 'expiry', 'login', 'missing', 'expired', 'used'])(
    'refuses changed or stale principal-bound challenge: %s', async boundary => {
      session(boundary === 'org-to-personal');
      const input = await signed();
      if (boundary === 'other-human') session(false, { id: OTHER });
      if (boundary === 'other-owner') session(true);
      if (boundary === 'org-to-personal') session();
      if (['purpose', 'target', 'expiry'].includes(boundary)) {
        const [stored] = await database.select().from(schema.challenges);
        const intent = JSON.parse(stored.challenge);
        if (boundary === 'purpose') intent.purpose = 'login';
        if (boundary === 'target') intent.agentDid = HUMAN;
        if (boundary === 'expiry') intent.expiresAt = new Date(Date.now() + 600_000).toISOString();
        await database.update(schema.challenges).set({ challenge: JSON.stringify(intent) });
      }
      if (boundary === 'login') await database.update(schema.challenges).set({ identityId: HUMAN });
      if (boundary === 'missing') input.challengeId = 'agentclaim_missing';
      if (boundary === 'expired') await database.update(schema.challenges).set({ expiresAt: new Date(0) });
      if (boundary === 'used') await database.update(schema.challenges).set({ usedAt: new Date() });
      expect((await POST(request(input))).status).toBe(boundary === 'target' ? 404 : 403);
      expect(await database.select().from(schema.attestations)).toEqual([]);
    },
  );
  it.each(['agent', 'presence', 'device', null])('requires an active human, not subtype %s', async subtype => {
    const input = await signed();
    await database.update(schema.identities).set({ subtype }).where(eq(schema.identities.id, HUMAN));
    expect((await POST(request(input))).status).toBe(403);
    await unchanged();
  });
  it.each(['actor-suspended', 'org-suspended', 'admin', 'removed', 'restricted', 'empty-services', 'personal-not-org'])(
    'rechecks acting organization authority: %s', async boundary => {
      session(true);
      const input = await signed();
      if (boundary === 'actor-suspended' || boundary === 'org-suspended') await database.update(schema.identities)
        .set({ suspendedAt: new Date() }).where(eq(schema.identities.id, boundary === 'actor-suspended' ? HUMAN : ORG));
      if (boundary === 'personal-not-org') await database.update(schema.identities).set({ scope: 'actor' }).where(eq(schema.identities.id, ORG));
      if (boundary === 'admin') await database.update(schema.identityMembers).set({ role: 'admin' }).where(eq(schema.identityMembers.identityDid, ORG));
      if (boundary === 'removed') await database.update(schema.identityMembers).set({ removedAt: new Date() }).where(eq(schema.identityMembers.identityDid, ORG));
      if (boundary === 'restricted' || boundary === 'empty-services') await database.update(schema.identityMembers)
        .set({ allowedServices: boundary === 'restricted' ? ['infer'] : [] }).where(eq(schema.identityMembers.identityDid, ORG));
      expect((await POST(request(input))).status).toBe(403);
      await unchanged();
    },
  );
  it.each(['claimed', 'ambiguous', 'removed-owner', 'provision', 'retired-provision', 'instance-history', 'transfer-history', 'adoption'])(
    'refuses target conflict, including changes since issuance: %s', async boundary => {
      const input = await signed();
      if (boundary === 'claimed') await database.update(schema.identityMembers).set({ memberDid: HUMAN }).where(eq(schema.identityMembers.identityDid, AGENT));
      if (boundary === 'ambiguous') await database.insert(schema.identityMembers).values({ identityDid: AGENT, memberDid: OTHER, role: 'owner' });
      if (boundary === 'removed-owner') await database.update(schema.identityMembers).set({ removedAt: new Date() }).where(eq(schema.identityMembers.identityDid, AGENT));
      if (boundary.includes('provision')) await database.insert(schema.agentProvisions).values({
        id: 'prior', servingDid: ORG, delegatorDid: HUMAN, agentDid: AGENT, handle: 'prior',
        harness: 'openclaw', placement: 'local', revokedAt: boundary === 'retired-provision' ? new Date() : null,
      });
      if (boundary.includes('history') || boundary === 'adoption') await database.insert(schema.attestations).values({
        id: 'retained', issuerDid: AGENT, subjectDid: AGENT, signature: 'retained-test-record',
        type: boundary === 'transfer-history' ? 'identity.owner.transferred' : boundary === 'adoption' ? 'agent.adopted' : 'instance.destroyed',
        contextType: boundary === 'instance-history' ? 'agent.instance' : 'identity',
      });
      expect((await POST(request(input))).status).toBe(409);
      expect((await database.select().from(schema.challenges))[0].usedAt).toBeNull();
      expect((await POST(request({ action: 'challenge', agentDid: AGENT }))).status).toBe(409);
    },
  );
  it.each([{ subtype: 'human' }, { subtype: 'device' }, { subtype: null }, { scope: 'business' }, { suspendedAt: new Date() }])(
    'rejects ineligible target %j before and after issuance', async patch => {
      const input = await signed();
      await database.update(schema.identities).set(patch).where(eq(schema.identities.id, AGENT));
      expect((await POST(request(input))).status).toBe(404);
      expect((await POST(request({ action: 'challenge', agentDid: AGENT }))).status).toBe(404);
      await unchanged();
    },
  );
  it.each([null, [], 'text', {}, { action: 'other' }, { action: 'challenge' },
    { action: 'challenge', agentDid: 'did:other:x' }, { action: 'challenge', agentDid: 1 },
    { action: 'challenge', agentDid: AGENT, ownerDid: HUMAN }, { action: 'claim', challengeId: 'login_1' },
  ])('rejects malformed and extra-field input %j', async body => {
    expect((await POST(request(body))).status).toBe(400);
    await unchanged();
  });
  it.each([{ actingFor: OTHER }, { subtype: 'agent' }, { actingAs: ORG, actingAsRole: 'agent' },
    { actingAs: ORG, actingAsRole: 'member' }])('refuses delegated principals %j', async extra => {
    session(false, extra);
    expect((await POST(request({ action: 'challenge', agentDid: AGENT }))).status).toBe(403);
    await unchanged();
  });
  it('rejects unauthenticated, malformed JSON, unknown target and missing signing service without leaking details', async () => {
    h.auth.mockResolvedValueOnce({ error: 'Unauthorized', status: 401 });
    expect((await POST(request({}))).status).toBe(401);
    expect((await POST(new Request('https://kernel.test', { method: 'POST', body: '{' }))).status).toBe(400);
    expect((await POST(request({ action: 'challenge', agentDid: 'did:imajin:missing' }))).status).toBe(404);
    const input = await signed();
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    const response = await POST(request(input));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Owner claim unavailable' });
    await unchanged();
  });
  it('rejects ambiguous recipient rows without altering retained memberships', async () => {
    const input = await signed();
    await database.insert(schema.identityMembers).values([
      { identityDid: AGENT, memberDid: HUMAN, role: 'member' },
      { identityDid: AGENT, memberDid: HUMAN, role: 'admin' },
    ]);
    await expect(claimSelfOwnedAgent(HUMAN, HUMAN, input)).rejects.toMatchObject({ status: 409 });
    expect(await database.select().from(schema.attestations)).toEqual([]);
  });
  it('publishes a valid API contract and keeps personal channel admission unchanged', async () => {
    const path = 'apps/kernel/api-spec/auth.yaml';
    const spec = parseDocument(readFileSync(path, 'utf8'), { uniqueKeys: true }).toJS();
    expect(spec.paths['/api/agents/claim'].post.responses).toHaveProperty('409');
    await SwaggerParser.validate({ openapi: spec.openapi, info: spec.info,
      paths: { '/api/agents/claim': spec.paths['/api/agents/claim'] },
      components: { securitySchemes: spec.components.securitySchemes } });
    await expect(requirePersonalChannelOwner(AGENT, HUMAN)).rejects.toMatchObject({ status: 403 });
  });
});
