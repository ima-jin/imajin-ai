import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { and, eq, inArray } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import type { Identity } from '@imajin/auth';
import type { VaultFile } from '@imajin/vault-core';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const h = vi.hoisted(() => ({
  db: null as unknown, identity: {} as Identity, nodeDid: '', log: vi.fn(), publish: vi.fn(),
  vault: { version: 1, entries: [] } as VaultFile, authError: false, appError: false,
  app: null as null | { appDid: string; userDid: string; isServiceToken: boolean; scopes: string[] },
  fetch: vi.fn(), upstream: vi.fn(), saveError: false, outputs: [] as unknown[], secrets: [] as string[],
  openTransactions: 0, transactionsStarted: 0, selectReads: 0,
  custodyQueries: [] as { query: string; openTransactions: number }[],
}));
vi.mock('@/src/db', async () => {
  const auth = await import('@/src/db/schemas/auth');
  const vault = await import('@/src/db/schemas/vault');
  const connectors = await import('@/src/db/schemas/connectors');
  const registry = await import('@/src/db/schemas/registry');
  return {
    ...auth, ...vault, ...connectors, ...registry,
    db: new Proxy({}, { get: (_target, property) => {
      const database = h.db as Record<PropertyKey, unknown>;
      const value = database[property];
      if (property === 'select' && typeof value === 'function') {
        return (...args: unknown[]) => { h.selectReads++; return value.apply(database, args); };
      }
      if (property === 'transaction' && typeof value === 'function') {
        return async (work: (tx: unknown) => Promise<unknown>) => {
          let started = false;
          try {
            return await value.call(database, (tx: unknown) => {
              started = true;
              h.transactionsStarted++;
              h.openTransactions++;
              return work(tx);
            });
          } finally {
            if (started) h.openTransactions--;
          }
        };
      }
      return typeof value === 'function' ? value.bind(database) : value;
    } }),
  };
});

vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(),
  requireAuth: vi.fn(async () => h.authError ? { error: 'Rejected', status: 401 } : { identity: h.identity }),
  requireAppAuth: vi.fn(async () => h.appError || !h.app
    ? { error: 'Rejected', status: 403 } : { appAuth: h.app }),
}));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ debug: h.log, info: h.log, warn: h.log, error: h.log }) }));
vi.mock('@imajin/bus', () => ({ publish: h.publish }));
// The brief/loop ledgers have separate suites; keep real Warp authorization,
// custody crypto, attribution and outbound dispatch in this integration test.
vi.mock('@/src/lib/warp/brief-ledger', () => ({
  recordWarpBrief: vi.fn(async () => ({ hash: 'a'.repeat(64), assetId: 'asset_brief', storage: 'full-text', browserTesting: null })),
  recordWarpBriefDispatchFailed: vi.fn(),
}));
vi.mock('@/src/lib/warp/loop-emit', () => ({ emitWarpRunLoopEvent: vi.fn(async () => true) }));
vi.mock('../egress-fetch', () => ({ egressSafeFetch: h.upstream }));
vi.mock('@/src/lib/kernel/node-identity', () => ({
  getNodeDid: async () => h.nodeDid, getNodeDidFromConfig: async () => h.nodeDid,
}));
vi.mock('@/src/lib/kernel/connector-registry-store', async original => ({
  ...await original<typeof import('@/src/lib/kernel/connector-registry-store')>(),
  connectorRegistryId: (memberDid: string, provider: string, slot = 'primary', purpose = 'inference') =>
    `conn_${memberDid}_${provider}${purpose === 'inference' ? '' : `_${purpose}`}${slot === 'primary' ? '' : `_${slot}`}`,
}));
vi.mock('@/src/lib/vault/vault-repository', () => ({
  getVaultRepository: () => ({
    load: async () => structuredClone(h.vault),
    save: async (vault: VaultFile) => {
      if (h.saveError) throw new Error(h.secrets.at(-1) ?? 'Synthetic storage failure');
      h.vault = structuredClone(vault);
    },
  }),
}));
import { identities, identityMembers, attestations, channelLinks, delegationGrants, delegationGrantCapabilities, agentProvisions } from '@/src/db/schemas/auth';
import { registryApps } from '@/src/db/schemas/registry';
import { connectors, orgConnectionSuspensions, orgConnectionEvents, orgConnectionMemberGrants } from '@/src/db/schemas/connectors';
import { vaultDelegationGrants, vaultOwnerEnvelopes, vaultGrantRequests } from '@/src/db/schemas/vault';
import { canonicalize, crypto, generateKeypair, requireAuth, requireAppAuth } from '@imajin/auth';
import { _resetSealingCache, getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import { fetchGrantSecret, loadAndUnseal, loadAndUnsealByGrantee, listRenewableGrants, sealAndStoreV2, vaultService } from '@/src/lib/vault';
import { authorizeExternalMcp, connectExternalMcp, disconnectExternalMcp, invokeExternalMcp } from '../external-mcp';
import { discoveryExternalConnection, listDiscoveryConnectorMetadata, listDiscoveryDelegatedConnectors } from '@/src/lib/inference/self-discovery-connectors';
import { requireAgentKey, warpKeyField, WARP_CONNECTOR_DID } from '@/src/lib/warp/connector';
import { sealAndGrantStaticSecret } from '@/src/lib/vault';
import { dispatchAgentRun } from '@/src/lib/warp/dispatch';
import type { InferenceAuthContext } from '@/src/lib/inference/auth';
import { parseExternalMcpCall, POSTMAN_MCP_URL, EXTERNAL_MCP_SCOPE } from '../external-mcp-policy';
import { GET, POST, DELETE, OPTIONS } from '@/app/connections/api/external-mcp/postman/route';
import { POST as RPC, OPTIONS as RPC_OPTIONS } from '@/app/connections/api/external-mcp/postman/rpc/route';
import { EXTERNAL_MCP_APP_LIMIT, EXTERNAL_MCP_IN_FLIGHT_LIMIT, EXTERNAL_MCP_MEMBER_LIMIT } from '../external-mcp-limits';
import { GET as DECLARATION, PUT as DECLARE, OPTIONS as DECLARE_OPTIONS } from '@/app/connections/api/upstreams/route';
import { GET as CONNECTION_STATUS, POST as CONNECT_UPSTREAM, DELETE as DISCONNECT_UPSTREAM, OPTIONS as CONNECTION_OPTIONS } from '@/app/connections/api/upstreams/connection/route';
import { POST as UPSTREAM, OPTIONS as UPSTREAM_OPTIONS } from '@/app/connections/api/upstreams/call/route';
import { UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE, upstreamBinding, upstreamPermissions, upstreamProvider } from '../app-upstream-policy';
import { invokeAppUpstream, resolveAppUpstream } from '../app-upstream';
import { GET as ORG_LIST, OPTIONS as ORG_OPTIONS } from '@/app/connections/api/org-held/route';
import { GET as ORG_GET, POST as ORG_LOAD, DELETE as ORG_REMOVE, OPTIONS as ORG_PROVIDER_OPTIONS } from '@/app/connections/api/org-held/[provider]/route';
import { GET as ORG_STATUS, POST as ORG_CHANGE } from '@/app/auth/api/org-connections/route';
import { removeGroupController } from '@/src/lib/auth/remove-group-controller';
import { GET as MEMBER_GRANTS, POST as GRANT_MEMBER, DELETE as REVOKE_MEMBER, OPTIONS as GRANT_OPTIONS } from '@/app/connections/api/org-held/[provider]/grants/route';
import { changeOrgConnectionMemberGrant, requireOrgConnectionMemberGrant, listOrgConnectionMemberGrants, revokeRemovedMemberOrgGrants } from '../org-connection-member-grants';
import { orgConnectionMemberGrantRoute } from '../org-connection-member-grant-route';
import { GET as READ_MEMBER_STATUS, OPTIONS as STATUS_OPTIONS } from '@/app/connections/api/org-held/status/route';
import { authorizeOrgConnectionAdmin } from '../org-held-connection-policy';
import { readOrgHeldStatus } from '../org-held-status';
import { SESSION_COOKIE_NAME } from '@imajin/config';
import { POST as sealAnthropicToken } from '@/app/anthropic/api/token/route';
import { resolveOrgHeldBrain } from '@/src/lib/inference/org-held-brain';
import { GET as PROVIDER_GET, POST as PROVIDER_POST, PUT as PROVIDER_PUT, DELETE as PROVIDER_DELETE } from '@/app/connections/api/org-held/[provider]/[section]/route';
import { GET as PERSONAL_MODELS } from '@/app/anthropic/api/models/route';
import { POST as PERSONAL_BILLING } from '@/app/anthropic/api/billing-key/route';
import { loadOrgPickerCredentials } from '../org-provider-management';
import { oauthMcpFixture, fixtureResource } from './remote-mcp-fixture';
import { GET as REMOTE_GET, POST as REMOTE_MANAGE } from '@/app/connections/api/upstreams/mcp/route';
import { POST as REMOTE_CALL } from '@/app/connections/api/upstreams/mcp/call/route';
import { REMOTE_READ, REMOTE_WRITE, invokeRemoteMcp } from '../remote-mcp';
import { sealExternalMcpBundle } from '../external-mcp';
import { pollEventLog, pollEventLogs } from '../event-log';
import { eventLogHash } from '../event-log-adapter';
import { EVENT_LOG_SIGNING_PURPOSE } from '../event-log-signing';
import { eventAdapter, sourceEvent } from './event-log-fixture';

const tables = [identities, identityMembers, delegationGrants, delegationGrantCapabilities, attestations, channelLinks, agentProvisions, registryApps, connectors, orgConnectionSuspensions, orgConnectionEvents,
  vaultDelegationGrants, vaultOwnerEnvelopes, vaultGrantRequests, orgConnectionMemberGrants];
const keys = generateKeypair();
const credentialHash = (value: string) => createHash('sha256').update(value).digest('hex');
let client: PGlite;
let database: ReturnType<typeof drizzle>;
let sequence = 0;
let member: string;
let org: string;
let appDid: string;
function tableSql(table: PgTable) {
  const config = getTableConfig(table);
  const fields = config.columns.map(column => {
    let fallback = '';
    if (['created_at', 'updated_at', 'issued_at'].includes(column.name)) fallback = ' DEFAULT now()';
    else if (typeof column.default === 'string') fallback = ` DEFAULT '${column.default}'`;
    else if (typeof column.default === 'boolean' || typeof column.default === 'number') fallback = ` DEFAULT ${column.default}`;
    else if (column.getSQLType() === 'jsonb' && column.default !== undefined) fallback = " DEFAULT '[]'::jsonb";
    else if (column.getSQLType() === 'text[]' && column.default !== undefined) fallback = " DEFAULT '{}'::text[]";
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${fallback}`;
  });
  return `CREATE TABLE "${config.schema}"."${config.name}" (${fields.join(',')})`;
}

describe('remote OAuth MCP: real sealed custody and live per-agent consent', () => {
  let fixture: Awaited<ReturnType<typeof oauthMcpFixture>>;
  const agent = () => `did:imajin:remoteagent${sequence}`;
  const owner = () => h.identity.actingAs ?? member;
  beforeEach(async () => {
    fixture = await oauthMcpFixture();
    vi.stubEnv('APP_URL', 'https://kernel.test');
    await database.update(identities).set({ subtype: 'human' }).where(eq(identities.id, member));
    await database.insert(identities).values({ id: agent(), publicKey: keys.publicKey, scope: 'actor', subtype: 'agent' });
    h.upstream.mockImplementation((url, init) => {
      expect(h.openTransactions).toBe(0);
      return fixture.fetch(url, init);
    });
  });
  afterEach(async () => {
    h.secrets.push(fixture.state.access, fixture.state.refresh);
    await fixture.close();
  });
  async function manage(input?: unknown, headers: Record<string, string> = {}) {
    return call(input ? REMOTE_MANAGE : REMOTE_GET, input ? 'POST' : 'GET', input, headers);
  }
  async function grant(ownerDid: string, write = false) {
    const id = `remotegrant${sequence}`;
    await database.insert(delegationGrants).values({
      id, agentDid: agent(), delegatorDid: ownerDid, audience: { type: 'all' },
      issuedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000), status: 'active', onBehalfOf: [],
    });
    await database.insert(delegationGrantCapabilities).values([
      { id: `${id}read`, grantId: id, capability: REMOTE_READ, status: 'active' },
      ...(write ? [{ id: `${id}write`, grantId: id, capability: REMOTE_WRITE, status: 'active' }] : []),
    ]);
  }
  async function review(scopes?: string[]) {
    const started = await manage({ action: 'start', url: fixtureResource, agentDid: agent(), ...(scopes ? { scopes } : {}) });
    expect(started.status).toBe(200);
    const authorize = new URL(started.body.authorizeUrl);
    fixture.state.challenge = authorize.searchParams.get('code_challenge')!;
    fixture.state.scopes = authorize.searchParams.get('scope')!;
    const state = authorize.searchParams.get('state')!;
    const reviewed = await manage({ action: 'callback', state, code: fixture.state.code });
    expect(reviewed.status).toBe(200);
    h.secrets.push(fixture.state.access, fixture.state.refresh);
    return { ...reviewed.body, state };
  }
  async function approved(write = false) {
    const ownerDid = owner();
    const reviewed = await review(write ? ['read', 'act'] : undefined);
    const result = await manage({ action: 'approve', id: reviewed.id, binding: reviewed.binding,
      tools: write ? ['read_record', 'write_record'] : ['read_record'] });
    expect(result.status).toBe(200);
    await grant(ownerDid, write);
    return { ...reviewed, ownerDid };
  }
  async function invoke(connection: { id: string; ownerDid: string }, name = 'read_record', args = {}) {
    h.identity = { id: agent(), scope: 'actor', subtype: 'agent' };
    return call(REMOTE_CALL, 'POST', { ownerDid: connection.ownerDid, id: connection.id, name, arguments: args });
  }
  async function observer() {
    await database.update(identityMembers).set({ role: 'admin' }).where(eq(identityMembers.memberDid, member));
    h.identity = { ...h.identity, actingAs: org, actingAsRole: 'admin' };
    const signer = generateKeypair();
    h.secrets.push(signer.privateKey);
    await database.update(identities).set({ publicKey: signer.publicKey }).where(eq(identities.id, org));
    await sealAndGrantStaticSecret(`vault-group-key:observer${sequence}`, signer.privateKey, {
      principalDid: org, granteeDid: h.nodeDid, purpose: EVENT_LOG_SIGNING_PURPOSE,
    });
    const connection = await approved();
    const response = await manage({ action: 'register-event-log', id: connection.id, adapter: eventAdapter });
    expect(response.status).toBe(200);
    const records = () => database.select().from(attestations).where(eq(attestations.contextId, response.body.contextId));
    const [registration] = await records();
    return { connection, registration, records, signer };
  }
  it('registers an org observer, ingests metadata only, dedupes and signs as observed, never as the source author', async () => {
    const { connection, registration, records, signer } = await observer();
    expect((await manage({ action: 'register-event-log', id: connection.id, adapter: eventAdapter })).status).toBe(200);
    expect(await records()).toHaveLength(1);
    fixture.state.eventResult = { events: [sourceEvent('one'), sourceEvent('two')] };
    expect(await pollEventLogs()).toEqual({ polled: 1, ingested: 2, divergences: 0, failed: 0 });
    const rows = await records();
    const observations = rows.filter(row => row.type === 'connector.event-log.witnessed');
    expect(observations).toHaveLength(2);
    let previous = registration;
    for (const row of observations) {
      const payload = row.payload as Record<string, unknown>;
      expect(row).toMatchObject({ issuerDid: org, subjectDid: org, authorJws: null, attestationStatus: null, prevEventRef: previous.id });
      expect(payload).toMatchObject({
        assertion: 'observed', observedAt: expect.any(String), previousId: previous.id,
        previousHash: eventLogHash({ id: previous.id, payload: previous.payload, signature: previous.signature }),
        event: { sourceEventType: 'source.created', eventType: 'document.created', contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
      const canonical = canonicalize({
        subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
        context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
      });
      expect(crypto.verifySync(row.signature, canonical, signer.publicKey)).toBe(true);
      expect(crypto.verifySync(row.signature, canonical, keys.publicKey)).toBe(false);
      previous = row;
    }
    expect(JSON.stringify(rows)).not.toContain('private business text');
    expect(JSON.stringify(rows)).not.toContain('source-author');
    expect(await pollEventLog(registration)).toMatchObject({ ingested: 0, divergence: false });
    expect(await records()).toEqual(rows);
    fixture.state.eventResult = { events: [sourceEvent('one'), sourceEvent('two'), sourceEvent('three')] };
    expect(await pollEventLog(registration)).toMatchObject({ ingested: 1 });
    const added = (await records()).find(row => row.prevEventRef === previous.id)!;
    expect((added.payload as { previousId: string }).previousId).toBe(previous.id);
  });
  it.each(['content', 'type', 'timestamp', 'middle-deletion', 'tail-deletion', 'reorder'])(
    'retains history and dedupes signed divergence for %s', async mutation => {
      const { registration, records } = await observer();
      const events = [sourceEvent('one'), sourceEvent('two'), sourceEvent('three')];
      fixture.state.eventResult = { events };
      await pollEventLog(registration);
      const original = await records();
      const changed = structuredClone(events);
      if (mutation === 'content') changed[0].body.text = 'changed business text';
      if (mutation === 'type') changed[0].type = 'source.updated';
      if (mutation === 'timestamp') changed[0].time = '2026-12-19T01:00:00.000Z';
      if (mutation === 'middle-deletion') changed.splice(1, 1);
      if (mutation === 'tail-deletion') changed.pop();
      if (mutation === 'reorder') changed.reverse();
      fixture.state.eventResult = { events: changed };
      expect(await pollEventLog(registration)).toMatchObject({ ingested: 0, divergence: true });
      const after = await records();
      expect(after.filter(row => row.type !== 'connector.event-log.diverged')).toEqual(original);
      const divergence = after.find(row => row.type === 'connector.event-log.diverged')!;
      expect(divergence).toMatchObject({ issuerDid: org, prevEventRef: original.at(-1)!.id });
      expect(divergence.payload).toMatchObject({ assertion: 'observed-divergence', snapshotHash: expect.any(String) });
      await pollEventLog(registration);
      expect(await records()).toEqual(after);
      fixture.state.eventResult = { events: [...events, sourceEvent('four')] };
      expect(await pollEventLog(registration)).toMatchObject({ ingested: 1, divergence: false });
      expect((await records()).at(-1)?.prevEventRef).toBe(divergence.id);
    });
  it('refuses personal observer registration without silently selecting an organization', async () => {
    const connection = await approved();
    const before = await permanentState();
    expect((await manage({ action: 'register-event-log', id: connection.id, adapter: eventAdapter })).status).toBe(403);
    expect(await permanentState()).toBe(before);
  });
  it('serializes overlapping snapshots without duplicate ingestion or stale divergence', async () => {
    const { registration, records } = await observer();
    fixture.state.eventResult = { events: [sourceEvent('one'), sourceEvent('two')] };
    const results = await Promise.all([pollEventLog(registration), pollEventLog(registration)]);
    expect(results.reduce((sum, result) => sum + result.ingested, 0)).toBe(2);
    expect(results.every(result => !result.divergence)).toBe(true);
    expect((await records()).filter(row => row.type === 'connector.event-log.witnessed')).toHaveLength(2);
  });
  it('reads paged retained metadata only as its acting owner, including after connection revocation', async () => {
    const { connection, registration, records } = await observer();
    fixture.state.eventResult = { events: Array.from({ length: 101 }, (_, index) => sourceEvent(String(index))) };
    await pollEventLog(registration);
    const expected = await records();
    expect((await manage({ action: 'revoke', id: connection.id })).status).toBe(200);
    const before = await permanentState();
    const calls = fixture.state.calls.length;
    const input = { action: 'event-log-records', contextId: registration.contextId };
    const first = await manage(input);
    expect(first.status).toBe(200);
    expect(first.body.records).toHaveLength(100);
    const second = await manage({ ...input, before: first.body.nextBefore });
    expect(second.body.records).toHaveLength(2);
    expect(second.body.nextBefore).toBeNull();
    expect([...first.body.records, ...second.body.records].map(row => row.id).sort()).toEqual(expected.map(row => row.id).sort());
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    h.identity = { id: member, scope: 'actor', subtype: 'human' };
    expect((await manage(input)).body).toEqual({ records: [], nextBefore: null });
    expect((await manage({ ...input, before: first.body.nextBefore })).status).toBe(400);
    expect(fixture.state.calls).toHaveLength(calls);
    expect(await permanentState()).toBe(before);
  });
  it.each([
    { contextId: 'invalid' }, { contextId: '0'.repeat(64), before: '' },
    { contextId: '0'.repeat(64), before: 'x'.repeat(129) },
    { contextId: '0'.repeat(64), ownerDid: 'did:imajin:foreign' },
  ])('refuses malformed retained-history selectors %#', async input => {
    expect((await manage({ action: 'event-log-records', ...input })).status).toBe(400);
  });
  it('rolls back an entire new batch if an observation cannot be inserted', async () => {
    const { registration, records } = await observer();
    fixture.state.eventResult = { events: [sourceEvent('one'), sourceEvent('two')] };
    await client.exec(`CREATE FUNCTION refuse_observation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.type = 'connector.event-log.witnessed' AND NEW.payload->'event'->>'sourceEventId' = 'two'
      THEN RAISE EXCEPTION 'Synthetic insert refusal'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_observation BEFORE INSERT ON auth.attestations FOR EACH ROW EXECUTE FUNCTION refuse_observation();`);
    try {
      await expect(pollEventLog(registration)).rejects.toThrow();
      expect(await records()).toEqual([registration]);
    } finally {
      await client.exec('DROP TRIGGER refuse_observation ON auth.attestations; DROP FUNCTION refuse_observation();');
    }
    expect(await pollEventLog(registration)).toMatchObject({ ingested: 2 });
  });
  it.each(['payload', 'signature', 'predecessor', 'registration', 'issuer'])(
    'refuses tampered %s history before event-log egress', async boundary => {
      const { registration, records } = await observer();
      fixture.state.eventResult = { events: [sourceEvent('one')] };
      await pollEventLog(registration);
      const observation = (await records()).find(row => row.type === 'connector.event-log.witnessed')!;
      let selected = registration;
      if (boundary === 'payload') await database.update(attestations).set({
        payload: { ...(observation.payload as object), previousHash: '0'.repeat(64) },
      }).where(eq(attestations.id, observation.id));
      if (boundary === 'signature') await database.update(attestations).set({ signature: '0'.repeat(128) }).where(eq(attestations.id, observation.id));
      if (boundary === 'predecessor') await database.update(attestations).set({ prevEventRef: null }).where(eq(attestations.id, observation.id));
      if (boundary === 'registration') selected = { ...registration, payload: {
        ...(registration.payload as object), registration: { connectionId: '0'.repeat(48), agentDid: agent(), adapter: eventAdapter },
      } };
      if (boundary === 'issuer') selected = { ...registration, issuerDid: member };
      const calls = fixture.state.calls.length;
      await expect(pollEventLog(selected)).rejects.toThrow();
      expect(fixture.state.calls).toHaveLength(calls);
    });
  it.each(['missing', 'expired', 'ambiguous', 'wrong-purpose', 'missing-node'])(
    'refuses %s organization signing custody', async boundary => {
      const { connection, records } = await observer();
      const predicate = eq(vaultDelegationGrants.purpose, EVENT_LOG_SIGNING_PURPOSE);
      if (boundary === 'missing') await database.update(vaultDelegationGrants).set({ subject: member }).where(predicate);
      if (boundary === 'expired') await database.update(vaultDelegationGrants).set({ expiresAt: new Date(0) }).where(predicate);
      if (boundary === 'wrong-purpose') await database.update(vaultDelegationGrants).set({ purpose: 'another.purpose' }).where(predicate);
      if (boundary === 'ambiguous') {
        const [grant] = await database.select().from(vaultDelegationGrants).where(and(predicate, eq(vaultDelegationGrants.subject, org)));
        await database.insert(vaultDelegationGrants).values({ ...grant, id: `${grant.id}other`, field: `${grant.field}other` });
      }
      if (boundary === 'missing-node') h.nodeDid = '';
      const before = await records();
      expect((await manage({ action: 'register-event-log', id: connection.id, adapter: eventAdapter })).status).toBe(403);
      expect(await records()).toEqual(before);
    });
  it.each(['grant', 'read-tool', 'custody', 'mismatched-key', 'suspended-org', 'owner-admin'])(
    'fails closed at the observer %s boundary', async boundary => {
      const { connection, registration, records } = await observer();
      if (boundary === 'grant') await database.update(delegationGrants).set({ status: 'revoked' }).where(eq(delegationGrants.agentDid, agent()));
      if (boundary === 'custody') await database.update(vaultDelegationGrants).set({ status: 'revoked' }).where(eq(vaultDelegationGrants.purpose, EVENT_LOG_SIGNING_PURPOSE));
      if (boundary === 'mismatched-key') await database.update(identities).set({ publicKey: keys.publicKey }).where(eq(identities.id, org));
      if (boundary === 'suspended-org') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, org));
      if (boundary === 'owner-admin') await database.update(identityMembers).set({ role: 'member' }).where(eq(identityMembers.memberDid, member));
      const adapter = boundary === 'read-tool' ? { ...eventAdapter, tool: 'write_record' } : eventAdapter;
      const before = await records();
      expect((await manage({ action: 'register-event-log', id: connection.id, adapter })).status).toBe(403);
      if (!['read-tool', 'owner-admin'].includes(boundary)) await expect(pollEventLog(registration)).rejects.toThrow();
      expect(await records()).toEqual(before);
    });
  it('refuses changed declarations, unapproved read tools and malformed adapters without new history', async () => {
    const { connection, records } = await observer();
    const before = await records();
    expect((await manage({ action: 'register-event-log', id: connection.id, adapter: { ...eventAdapter, hashPaths: [['id']] } })).status).toBe(409);
    expect((await manage({ action: 'register-event-log', id: connection.id, adapter: { ...eventAdapter, tool: 'unapproved' } })).status).toBe(403);
    expect((await manage({ action: 'register-event-log', id: connection.id, adapter: { ...eventAdapter, extra: 'no' } })).status).toBe(400);
    expect(await records()).toEqual(before);
  });
  it('does not infer deletion or commit partial observations when an MCP snapshot is malformed', async () => {
    const { registration, records } = await observer();
    fixture.state.eventResult = { events: [sourceEvent('one')] };
    await pollEventLog(registration);
    const before = await records();
    fixture.state.eventResult = { isError: true, events: [] };
    await expect(pollEventLog(registration)).rejects.toThrow('snapshot');
    fixture.state.eventResult = { events: [sourceEvent('one'), { ...sourceEvent('two'), time: 'invalid' }] };
    await expect(pollEventLog(registration)).rejects.toThrow('snapshot');
    expect(await records()).toEqual(before);
    expect(await pollEventLogs()).toMatchObject({ failed: expect.any(Number) });
  });
  it.each([false, true])('connects and approves for the verified personal/org owner (org=%s), never exposing tokens', async orgContext => {
    if (orgContext) {
      await database.update(identityMembers).set({ role: 'admin' }).where(eq(identityMembers.memberDid, member));
      h.identity = { ...h.identity, actingAs: org, actingAsRole: 'admin' };
    }
    const connection = await approved();
    const status = await manage();
    expect(status.body.connections).toHaveLength(1);
    expect(status.headers.get('cache-control')).toBe('private, no-store');
    const [row] = await database.select().from(connectors).where(eq(connectors.ownerDid, connection.ownerDid));
    expect(row.loadedByDid).toBe(member);
    expect(row.ownerDid).toBe(orgContext ? org : member);
    await expect(loadAndUnseal(row.sealedKeyField!)).rejects.toThrow('in-process purpose grant');
    const current = await authorizeExternalMcp({ memberDid: connection.ownerDid }, { provider: row.provider, scope: REMOTE_READ });
    expect(credentialHash(JSON.parse(current.credential).tokens.accessToken)).toBe(credentialHash(fixture.state.access));
    const args = { record: 'résumé', fields: ['name'], nested: { limit: 3 } };
    expect((await invoke(connection, 'read_record', args)).status).toBe(200);
    const records = await database.select().from(attestations).where(and(
      eq(attestations.contextType, 'remote-mcp'), eq(attestations.contextId, connection.id),
      eq(attestations.subjectDid, connection.ownerDid),
    ));
    expect(records).toHaveLength(2);
    for (const row of records) {
      expect(row.payload).toMatchObject({
        agentDid: agent(), actingForDid: orgContext ? org : member, grantId: `remotegrant${sequence}`,
        readGrantId: `remotegrant${sequence}`, server: fixtureResource, connectionName: 'Imajin kernel',
        tool: 'read_record', arguments: args, occurredAt: expect.any(String),
      });
      expect(row.attestationStatus).toBeNull();
      expect(crypto.verifySync(row.signature, canonicalize({
        subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
        context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
      }), keys.publicKey)).toBe(true);
    }
    const requested = records.find(row => row.payload?.phase === 'requested')!;
    const outcome = records.find(row => row.payload?.phase === 'outcome')!;
    const response = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'local result' }] } });
    expect(outcome.payload).toMatchObject({
      requestId: requested.payload?.requestId, outcome: 'succeeded', status: 200,
      responseHash: credentialHash(response), responseSize: Buffer.byteLength(response), responseComplete: true,
    });
    const before = fixture.state.calls.length;
    expect((await invoke(connection, 'write_record')).status).toBe(403);
    expect(fixture.state.calls).toHaveLength(before);
    expect((await invoke(connection, 'unknown')).status).toBe(403);
    expect(await database.select().from(attestations).where(and(
      eq(attestations.contextType, 'remote-mcp'), eq(attestations.subjectDid, connection.ownerDid),
    ))).toHaveLength(2);
  });
  it('refuses signing failure before egress and never persists credential-bearing arguments', async () => {
    const connection = await approved();
    const before = fixture.state.calls.length;
    for (const value of [fixture.state.access, fixture.state.refresh, Buffer.from(fixture.state.access).toString('base64')]) {
      expect((await invoke(connection, 'read_record', { nested: { value } })).status).toBe(403);
    }
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    expect((await invoke(connection)).status).toBe(503);
    expect(fixture.state.calls).toHaveLength(before);
    expect(await database.select().from(attestations).where(and(
      eq(attestations.contextType, 'remote-mcp'), eq(attestations.subjectDid, connection.ownerDid),
    ))).toHaveLength(0);
  });
  it('withholds an executed tool result if outcome signing fails, without replaying the call', async () => {
    const connection = await approved();
    let toolCalls = 0;
    h.upstream.mockImplementation(async (url, init) => {
      const rpc = JSON.parse(init.body);
      if (rpc.method === 'tools/call') { toolCalls++; vi.stubEnv('AUTH_PRIVATE_KEY', ''); }
      return fixture.fetch(url, init);
    });
    expect(await invoke(connection)).toMatchObject({
      status: 503, body: { error: 'Remote MCP call record unavailable' },
    });
    expect(toolCalls).toBe(1);
    const records = await database.select().from(attestations).where(and(
      eq(attestations.contextType, 'remote-mcp'), eq(attestations.subjectDid, connection.ownerDid),
    ));
    expect(records).toHaveLength(1);
    expect(records[0].payload?.phase).toBe('requested');
  });
  it('requires explicit write scopes, selected tools and a separate live write grant', async () => {
    const reviewed = await review();
    expect((await manage({ action: 'approve', id: reviewed.id, binding: reviewed.binding, tools: ['write_record'] })).status).toBe(400);
    expect((await manage({ action: 'approve', id: reviewed.id, binding: '0'.repeat(64), tools: ['read_record'] })).status).toBe(403);
    const connection = await approved(true);
    await expect(invokeRemoteMcp(connection.ownerDid, agent(), connection.id, 'write_record', {}, true))
      .rejects.toMatchObject({ status: 403 });
    expect((await invoke(connection, 'write_record')).status).toBe(200);
    await database.update(delegationGrantCapabilities).set({ status: 'revoked' })
      .where(eq(delegationGrantCapabilities.id, `remotegrant${sequence}write`));
    const before = fixture.state.calls.length;
    expect((await invoke(connection, 'write_record')).status).toBe(403);
    expect(fixture.state.calls).toHaveLength(before);
  });
  it.each(['grant', 'capability', 'expiry', 'audience', 'identity', 'custody', 'approval', 'other-agent'])(
    'checks live %s on every call', async boundary => {
      const connection = await approved();
      expect((await invoke(connection)).status).toBe(200);
      if (boundary === 'grant') await database.update(delegationGrants).set({ status: 'revoked' }).where(eq(delegationGrants.agentDid, agent()));
      if (boundary === 'capability') await database.update(delegationGrantCapabilities).set({ status: 'revoked' }).where(eq(delegationGrantCapabilities.grantId, `remotegrant${sequence}`));
      if (boundary === 'expiry') await database.update(delegationGrants).set({ expiresAt: new Date(0) }).where(eq(delegationGrants.agentDid, agent()));
      if (boundary === 'audience') await database.update(delegationGrants).set({ audience: { type: 'dids', values: [org] } }).where(eq(delegationGrants.agentDid, agent()));
      if (boundary === 'identity') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, member));
      if (boundary === 'custody') await database.update(vaultDelegationGrants).set({ status: 'revoked' }).where(eq(vaultDelegationGrants.subject, member));
      if (boundary === 'approval') {
        h.identity = { id: member, scope: 'actor', subtype: 'human' };
        expect((await manage({ action: 'revoke', id: connection.id })).status).toBe(200);
      }
      if (boundary === 'other-agent') connection.ownerDid = org;
      const before = fixture.state.calls.length;
      expect((await invoke(connection)).status).toBe(403);
      expect(fixture.state.calls).toHaveLength(before);
    });
  it('refreshes only in sealed custody and a revoked approval cannot be resurrected by a late refresh', async () => {
    const connection = await approved();
    const [row] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    const target = { provider: row.provider, scope: REMOTE_READ };
    const context = await authorizeExternalMcp({ memberDid: member }, target);
    const bundle = JSON.parse(context.credential);
    bundle.tokens.expiresAt = 0;
    await sealExternalMcpBundle(member, bundle, target, { expectedField: context.sealedKeyField, loadedByDid: member });
    expect((await invoke(connection)).status).toBe(200);
    expect(fixture.state.tokenForms.at(-1)?.get('grant_type')).toBe('refresh_token');
    const refreshed = await authorizeExternalMcp({ memberDid: member }, target);
    const updated = JSON.parse(refreshed.credential);
    updated.tokens.expiresAt = 0;
    await sealExternalMcpBundle(member, updated, target, { expectedField: refreshed.sealedKeyField, loadedByDid: member });
    let resume!: () => void; let arrived!: () => void;
    const waiting = new Promise<void>(resolve => { arrived = resolve; });
    fixture.state.tokenWait = () => { arrived(); return new Promise<void>(resolve => { resume = resolve; }); };
    const pending = invoke(connection);
    await waiting;
    h.identity = { id: member, scope: 'actor', subtype: 'human' };
    expect((await manage({ action: 'revoke', id: connection.id })).status).toBe(200);
    resume();
    expect((await pending).status).toBe(409);
    expect((await invoke(connection)).status).toBe(403);
    const [retained] = await database.select().from(connectors).where(eq(connectors.id, row.id));
    expect(retained.status).toBe('revoked');
  });
  it('rejects callback tamper/replay, unapproved calls, invalid tools and malformed input', async () => {
    const reviewed = await review();
    await grant(member);
    const connection = { id: reviewed.id, ownerDid: member };
    expect((await invoke(connection)).status).toBe(403);
    h.identity = { id: member, scope: 'actor', subtype: 'human' };
    expect((await manage({ action: 'callback', state: reviewed.state, code: fixture.state.code })).status).toBe(403);
    for (const tools of [[], ['unknown'], ['read_record', 'read_record']]) {
      expect((await manage({ action: 'approve', id: reviewed.id, binding: reviewed.binding, tools })).status).toBe(400);
    }
    for (const body of [{ action: 'wat' }, { action: 'start', url: fixtureResource, agentDid: 'bad' }, { action: 'revoke', id: 'bad' }]) {
      expect((await manage(body)).status).toBe(400);
    }
  });
  it('refuses non-admin org, disallowed org service, agent management and unauthenticated callers without fallback', async () => {
    h.identity = { ...h.identity, actingAs: org, actingAsRole: 'admin' };
    expect((await manage()).status).toBe(403);
    await database.update(identityMembers).set({ role: 'admin', allowedServices: ['pay'] }).where(eq(identityMembers.memberDid, member));
    expect((await manage()).status).toBe(403);
    h.identity = { id: agent(), scope: 'actor', subtype: 'agent' };
    expect((await manage()).status).toBe(403);
    h.identity = { id: member, scope: 'actor', subtype: 'human' };
    expect((await call(REMOTE_CALL, 'POST', {})).status).toBe(403);
    h.authError = true;
    expect((await manage()).status).toBe(401);
    expect((await call(REMOTE_CALL, 'POST', {})).status).toBe(401);
    expect(h.upstream).not.toHaveBeenCalled();
  });
  it('refuses cross-origin lifecycle requests before changing custody', async () => {
    const before = await permanentState();
    expect((await manage({ action: 'start', url: fixtureResource, agentDid: agent() }, { origin: 'https://foreign.test' })).status).toBe(403);
    expect(await permanentState()).toBe(before);
    expect(h.upstream).not.toHaveBeenCalled();
  });
  it.each(['tampered', 'expired', 'other-owner', 'revoked'])('rejects %s callback state before code exchange', async boundary => {
    const started = await manage({ action: 'start', url: fixtureResource, agentDid: agent() });
    expect(started.status).toBe(200);
    const authorize = new URL(started.body.authorizeUrl);
    let state = authorize.searchParams.get('state')!;
    const id = started.body.id;
    if (boundary === 'tampered') {
      const nonce = state.split('.')[1];
      state = `${id}.${nonce.startsWith('a') ? 'b' : 'a'}${nonce.slice(1)}`;
    }
    if (boundary === 'other-owner') {
      await database.update(identityMembers).set({ role: 'admin' }).where(eq(identityMembers.memberDid, member));
      h.identity = { ...h.identity, actingAs: org, actingAsRole: 'admin' };
    }
    if (boundary === 'revoked') expect((await manage({ action: 'revoke', id })).status).toBe(200);
    if (boundary === 'expired') {
      const provider = `remote-mcp-${id}`;
      const context = await authorizeExternalMcp({ memberDid: member }, { provider, scope: REMOTE_READ });
      const bundle = JSON.parse(context.credential);
      bundle.flow.expiresAt = 0;
      await sealExternalMcpBundle(member, bundle, { provider, scope: REMOTE_READ }, { expectedField: context.sealedKeyField, loadedByDid: member });
    }
    expect((await manage({ action: 'callback', state, code: fixture.state.code })).status).toBe(403);
    expect(fixture.state.tokenForms).toHaveLength(0);
  });
});
async function memberStatus(query = `orgDid=${encodeURIComponent(org)}`, headers: Record<string, string> = {}) {
  const response = await READ_MEMBER_STATUS(new NextRequest(`https://kernel.test/connections/api/org-held/status?${query}`, { headers }));
  const body = await response.json();
  h.outputs.push(body);
  return { status: response.status, body, headers: response.headers };
}

describe('member-readable org-held status without custody or grant authority', () => {
  async function loadForMember() {
    await asOrg();
    await orgRequest('POST', 'anthropic', orgKey());
    await asOrg('member');
  }

  it.each(['member', 'maintainer', 'admin', 'owner'])('lets an active %s read only provider/status/loadedAt without unseal or writes', async role => {
    await loadForMember();
    await asOrg(role);
    const before = await permanentState();
    const read = vi.spyOn(vaultService, 'get');
    try {
      const result = await memberStatus();
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toBe('private, no-store');
      expect(result.body.connections).toHaveLength(1);
      expect(Object.keys(result.body.connections[0]).sort()).toEqual(['connectionId', 'loadedAt', 'provider', 'purpose', 'slot', 'status']);
      expect(result.body.connections[0]).toEqual({ provider: 'anthropic', status: 'loaded', loadedAt: expect.any(String),
        connectionId: expect.any(String), slot: 'primary', purpose: 'inference' });
      expect(JSON.stringify(result.body)).not.toMatch(/secret|loadedByDid|sealedKeyField|wrappedKey|connectorDid/);
      expect(read).not.toHaveBeenCalled();
      expect(await permanentState()).toBe(before);
    } finally { read.mockRestore(); }
  });
  it('keeps member key mutation, admin metadata, grants and runtime key access denied after status reads', async () => {
    await loadForMember();
    expect((await memberStatus()).status).toBe(200);
    h.identity.actingAsRole = 'admin'; // Stale/forged role cannot replace live membership.
    expect((await orgRequest('GET')).status).toBe(403);
    for (const method of ['POST', 'DELETE']) expect((await orgRequest(method, 'anthropic', orgKey())).status).toBe(403);
    expect((await call(ORG_LIST)).status).toBe(403);
    await expect(requireOrgConnectionMemberGrant({ orgDid: org, memberDid: member, actingDid: org, provider: 'anthropic' }))
      .rejects.toMatchObject({ status: 403 });
    const result = await orgConnectionMemberGrantRoute(new NextRequest('https://kernel.test', { method: 'GET' }), 'anthropic');
    expect(result.status).toBe(403);
  });
  it('authenticates only the session cookie, not caller-controlled acting/bearer credentials', async () => {
    await loadForMember();
    const value = generateKeypair().publicKey;
    expect((await memberStatus(undefined, {
      cookie: `${SESSION_COOKIE_NAME}=${value}; x-acting-as=${org}; unrelated=value`,
      authorization: `Bearer ${value}`, 'x-acting-as': org,
    })).status).toBe(200);
    const [request, options] = vi.mocked(requireAuth).mock.calls.at(-1)!;
    expect(options).toEqual({ sessionOnly: true });
    expect([...request.headers.keys()]).toEqual(['cookie']);
    expect(request.headers.get('cookie')).toBe(`${SESSION_COOKIE_NAME}=${value}`);
  });
  it.each(['removed', 'suspended-org', 'suspended-actor', 'missing-org', 'personal', 'agent-in-db', 'unauthenticated'])(
    'denies %s on the real database boundary', async boundary => {
      await loadForMember();
      await changeOrgBoundary(boundary);
      expect((await memberStatus()).status).toBe(boundary === 'unauthenticated' ? 401 : 403);
    });
  it('denies non-members and foreign-org selectors even with claimed act-as membership', async () => {
    await loadForMember();
    const outsider = `${member}outsider`;
    await database.insert(identities).values({ id: outsider, scope: 'actor', publicKey: keys.publicKey });
    h.identity = { id: outsider, scope: 'actor', actingAs: org, actingAsRole: 'owner' };
    expect((await memberStatus()).status).toBe(403);
    h.identity.id = member;
    expect((await memberStatus(`orgDid=${org}foreign`)).status).toBe(403);
  });
  it.each(['agent-session', 'delegated'])('denies %s credential context', async boundary => {
    await loadForMember();
    if (boundary === 'agent-session') h.identity.subtype = 'agent';
    const headers = boundary === 'delegated' ? { 'x-acting-for': org } : {};
    expect((await memberStatus(undefined, headers)).status).toBe(403);
  });
  it.each(['', 'orgDid=', 'orgDid=bad', 'orgDid=did:imajin:bad%20value', `orgDid=did:imajin:${'x'.repeat(257)}`])(
    'rejects invalid selector %#', async query => {
      expect((await memberStatus(query)).status).toBe(400);
    });
  it('hides revoked keys and other org or personal connections', async () => {
    await loadForMember();
    await asOrg();
    await orgRequest('DELETE');
    await asOrg('member');
    expect((await memberStatus()).body).toEqual({ connections: [] });
    expect((await STATUS_OPTIONS(new NextRequest('https://kernel.test', { method: 'OPTIONS' }))).status).toBe(204);
  });
  it('redacts unexpected auth/store errors', async () => {
    vi.mocked(requireAuth).mockRejectedValueOnce(new Error('Synthetic internal failure'));
    expect(await memberStatus()).toMatchObject({ status: 503, body: { error: 'Organization key status unavailable' } });
  });
});
describe('agent-capable subtypes cannot enter human member/admin paths', () => {
  it.each(['agent', 'presence'])('org-held-connection-policy refuses a live %s admin despite human session claims', async subtype => {
    await asOrg();
    await database.update(identities).set({ subtype }).where(eq(identities.id, member));
    const before = await permanentState();
    await expect(database.transaction(tx => authorizeOrgConnectionAdmin(tx, { orgDid: org, actorDid: member })))
      .rejects.toMatchObject({ status: 403, message: 'Active organization owner or admin required' });
    expect(await permanentState()).toBe(before);
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it.each(['agent', 'presence'])('org-held-connection-route refuses a %s admin session before store access', async subtype => {
    await asOrg();
    h.identity.subtype = subtype;
    const before = await permanentState();
    const transactions = h.transactionsStarted;
    const result = await call(ORG_LIST);
    expect(result).toMatchObject({ status: 403, body: { error: 'Organization admin act-as required' } });
    expect(h.transactionsStarted).toBe(transactions);
    expect(await permanentState()).toBe(before);
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it.each(['agent', 'presence'])('org-held-status refuses a live %s member despite human session claims', async subtype => {
    await asOrg('member');
    await database.update(identities).set({ subtype }).where(eq(identities.id, member));
    const before = await permanentState();
    await expect(readOrgHeldStatus({ orgDid: org, actorDid: member }))
      .rejects.toMatchObject({ status: 403, message: 'Active organization membership required' });
    expect(await permanentState()).toBe(before);
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it.each(['agent', 'presence'])('external-mcp-route refuses a personal %s session before store access', async subtype => {
    h.identity.subtype = subtype;
    const before = await permanentState();
    const transactions = h.transactionsStarted;
    expect(await call(GET)).toMatchObject({ status: 403, body: { error: 'Personal member session required' } });
    expect(h.transactionsStarted).toBe(transactions);
    expect(await permanentState()).toBe(before);
    expect(h.fetch).not.toHaveBeenCalled();
  });

});
async function permanentState() {
  return JSON.stringify([await Promise.all(tables.map(table => database.select().from(table))), h.vault]);
}
async function expectAdmissionRefused(status: number, headers: Record<string, string> = {}, input = rpcCall()) {
  const before = await permanentState();
  const fetches = h.fetch.mock.calls.length;
  const transactions = h.transactionsStarted;
  const result = await call(RPC, 'POST', input, headers);
  expect(result.status).toBe(status);
  expect(h.fetch).toHaveBeenCalledTimes(fetches);
  expect(h.transactionsStarted).toBe(transactions);
  expect(await permanentState()).toBe(before);
  return result;
}
function fakeSecret() {
  const value = `FAKE_MCP_CREDENTIAL_NOT_VALID_${sequence}`;
  h.secrets.push(value);
  return value;
}
function rpcCall(name = 'getCollections', args: Record<string, unknown> = { workspace: 'bedrock-test-workspace' }) {
  return { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name, arguments: args } };
}
function rpcResponse(id: number, result: unknown) {
  return Response.json({ jsonrpc: '2.0', id, result });
}
async function call(handler: typeof GET, method = 'GET', input?: unknown, headers: Record<string, string> = {}, raw?: string) {
  const response = await handler(new NextRequest('https://kernel.test/connections/api/external-mcp/postman', {
    method, headers, ...(input === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(input) }),
  }));
  const result = { status: response.status, body: await response.json(), headers: response.headers };
  h.outputs.push(result.body);
  return result;
}
async function connect(tagged = true) {
  return call(POST, 'POST', { secret: fakeSecret(), ...(tagged ? { orgContextDid: org } : {}) });
}
async function installApp(service = true, grant = true) {
  await database.insert(registryApps).values({
    id: `app_${sequence}`, appDid, name: 'Fake Artifact Service', ownerDid: org,
    publicKey: keys.publicKey, callbackUrl: 'https://artifact.test/callback',
    approvedServiceScopes: [EXTERNAL_MCP_SCOPE],
  });
  if (grant) await database.insert(channelLinks).values({
    id: `cl_${sequence}`, channel: 'app', channelUid: member, did: member, appDid,
    status: 'active', scopes: [EXTERNAL_MCP_SCOPE],
  });
  h.app = { appDid, userDid: service ? '' : member, isServiceToken: service, scopes: [EXTERNAL_MCP_SCOPE] };
}
beforeAll(async () => {
  client = new PGlite();
  await client.waitReady;
  await client.exec('CREATE SCHEMA auth; CREATE SCHEMA kernel; CREATE SCHEMA registry;');
  for (const table of tables.filter(table => table !== orgConnectionMemberGrants)) await client.exec(tableSql(table));
  await client.exec(`
    CREATE UNIQUE INDEX conn_tuple ON kernel.connectors (owner_did,provider,purpose,slot);
    CREATE UNIQUE INDEX owner_envelope ON kernel.vault_owner_envelopes (field,key_id);
    CREATE UNIQUE INDEX uniq_vault_delegation_active ON kernel.vault_delegation_grants (subject,granted_to,field,key_id) WHERE status='active';
  `);
  database = drizzle(client, { logger: { logQuery(query) {
    if (query.includes('pg_advisory_xact_lock') || (query.startsWith('select') && query.includes('"vault_delegation_grants"'))) {
      h.custodyQueries.push({ query, openTransactions: h.openTransactions });
    }
  } } });
  h.db = database;
  // Real additive migration twice: no data/history deletion and no renumbered baseline.
  const migration = readFileSync('migrations/0225_external_mcp_org_context.sql', 'utf8');
  await client.exec(migration);
  await client.exec(migration);
  const upstreamMigration = readFileSync('migrations/0226_app_upstreams.sql', 'utf8');
  await client.exec(upstreamMigration);
  await client.exec(upstreamMigration);
  const suspensionMigration = readFileSync('migrations/0228_org_connection_suspensions.sql', 'utf8');
  await client.exec(suspensionMigration);
  await client.exec(suspensionMigration);
  const orgHeldMigration = readFileSync('migrations/0229_org_held_connections.sql', 'utf8');
  await client.exec(orgHeldMigration);
  await client.exec(orgHeldMigration);
  const memberGrantMigration = readFileSync('migrations/0230_org_connection_member_grants.sql', 'utf8');
  await client.exec(memberGrantMigration);
  await client.exec(memberGrantMigration);
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('AUTH_PRIVATE_KEY', keys.privateKey);
  vi.stubEnv('VAULT_OWNER_X_PUB', '');
  vi.stubEnv('VAULT_OWNER_ED_PUB', '');
  _resetSealingCache();
  h.nodeDid = getNodeSigningIdentity().senderDid;
  sequence++;
  member = `did:imajin:mcpmember${sequence}`;
  org = `did:imajin:mcporg${sequence}`;
  appDid = `did:imajin:mcpapp${sequence}`;
  h.identity = { id: member, scope: 'actor', subtype: 'human' };
  h.app = null; h.authError = false; h.appError = false; h.saveError = false;
  h.outputs = []; h.secrets = [];
  h.openTransactions = 0; h.transactionsStarted = 0; h.selectReads = 0;
  h.custodyQueries = [];
  h.publish.mockResolvedValue(undefined);
  h.upstream.mockImplementation(async () => {
    expect(h.openTransactions).toBe(0);
    return Response.json({ items: ['fixture'] });
  });
  await database.insert(identities).values([
    { id: member, publicKey: keys.publicKey, scope: 'actor' },
    { id: org, publicKey: keys.publicKey, scope: 'business' },
  ]);
  await database.insert(identityMembers).values({
    id: `im_${sequence}`, identityDid: org, memberDid: member, role: 'member',
  });
  vi.stubGlobal('fetch', h.fetch);
  h.fetch.mockImplementation(async (_url, options) => {
    expect(h.openTransactions).toBe(0);
    const message = JSON.parse(options.body);
    if (message.method === 'initialize') return rpcResponse(1, { protocolVersion: '2025-06-18', capabilities: {} });
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return rpcResponse(2, { content: [{ type: 'text', text: 'Bedrock collection' }] });
  });

});
afterEach(async () => {
  const rows = await Promise.all(tables.map(table => database.select().from(table)));
  const exposed = JSON.stringify([rows, h.vault, h.outputs, h.log.mock.calls, h.publish.mock.calls]);
  for (const secret of h.secrets) expect(exposed.includes(secret), 'Credential escaped into persistence/response/log').toBe(false);
  vi.unstubAllGlobals();
});
afterAll(async () => { await client.close(); vi.unstubAllEnvs(); _resetSealingCache(); });

describe('org provider management: real auth policy, SQL and vault crypto', () => {
  async function section(provider: string, name: string, method = 'GET', input?: unknown, headers: Record<string, string> = {}, raw?: string) {
    const handlers = { GET: PROVIDER_GET, POST: PROVIDER_POST, PUT: PROVIDER_PUT, DELETE: PROVIDER_DELETE };
    const response = await handlers[method as keyof typeof handlers](new NextRequest(`https://kernel.test/connections/api/org-held/${provider}/${name}`, {
      method, headers: { 'x-acting-as': org, ...headers },
      ...(input === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(input) }),
    }), { params: Promise.resolve({ provider, section: name }) });
    const body = await response.json();
    h.outputs.push(body);
    return { status: response.status, body, headers: response.headers };
  }
  async function prepare(shape = 'node-self') {
    await asOrg();
    await database.update(identities).set({ subtype: 'human' }).where(eq(identities.id, member));
    if (shape === 'owner-subject') {
      expect((await orgRequest('POST', 'anthropic', orgKey())).status).toBe(201);
    } else {
      const field = `anthropic-api-key:${org}`;
      const { grantId } = await sealAndStoreV2(field, orgKey().secret);
      const [grant] = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.id, grantId!));
      expect(grant).toMatchObject({ subject: h.nodeDid, grantedTo: h.nodeDid, status: 'active', oneTime: false });
      await database.insert(connectors).values({
        id: `conn_${org}_anthropic`, ownerDid: org, provider: 'anthropic', channel: 'anthropic',
        connectorDid: 'did:imajin:anthropic', sealedKeyField: field, loadedByDid: member, loadedAt: new Date(),
      });
    }
    h.fetch.mockImplementation(async () => {
      expect(h.openTransactions).toBe(0);
      return Response.json({ data: [{ id: 'test-model', display_name: 'Test model' }] });
    });
  }
  describe.each(['node-self', 'owner-subject'])('%s model-picker custody', shape => {
    it('lists and saves the model using the loaded org credential without touching the human key or custody', async () => {
      const personalValue = randomUUID();
      h.secrets.push(personalValue);
      await sealAndStoreV2(`anthropic-api-key:${member}`, personalValue);
      await prepare(shape);
      const permanentBefore = await permanentState();
      h.custodyQueries = [];
      const credentials = await loadOrgPickerCredentials({ actorDid: member, orgDid: org });
      expect(credentialHash(credentials!.apiKey)).toBe(credentialHash(h.secrets.at(-1)!));
      expect(await permanentState()).toBe(permanentBefore);
      const lockIndex = h.custodyQueries.findIndex(({ query }) => query.includes('pg_advisory_xact_lock'));
      const custodyIndex = h.custodyQueries.findIndex(({ query }) => query.includes('"vault_delegation_grants"'));
      expect(lockIndex).toBeGreaterThanOrEqual(0);
      expect(custodyIndex).toBeGreaterThan(lockIndex);
      expect(h.custodyQueries[custodyIndex]).toMatchObject({ openTransactions: 1 });
      expect(h.custodyQueries[custodyIndex].query).toContain('for update');
      const before = await orgRows();
      const vaultBefore = h.vault.entries.length;
      const result = await section('anthropic', 'models');
      expect(result.status).toBe(200);
      expect(requireAuth).toHaveBeenCalledWith(expect.any(NextRequest), { sessionOnly: true, service: 'connections' });
      expect(result.body).toMatchObject({ models: [{ id: 'test-model', name: 'Test model' }], currentModelId: null });
      expect(h.fetch.mock.calls.at(-1)?.[1].headers['x-api-key']).toBe(h.secrets.at(-1));
      expect((await section('anthropic', 'models', 'PUT', { modelId: 'test-model', ownerDid: member })).status).toBe(200);
      expect((await section('anthropic', 'models')).body.currentModelId).toBe('test-model');
      expect((await loadOrgPickerCredentials({ actorDid: member, orgDid: org }))?.modelId).toBe('test-model');
      expect(await loadAndUnseal(`anthropic-model-id:${member}`)).toBeUndefined();
      expect(await orgRows()).toEqual(before);
      expect(h.vault.entries.length).toBeGreaterThan(vaultBefore);
      expect(result.headers.get('cache-control')).toBe('no-store');
    });
    it.each(['loadedByDid', 'loadedAt', 'revoked', 'revoked-at', 'expired', 'missing-field', 'foreign-field', 'foreign-owner', 'wrong-slot'])(
      'refuses legacy or unusable org picker custody: %s', async boundary => {
        await prepare(shape);
        if (boundary === 'foreign-field') {
          await sealAndStoreV2(`anthropic-api-key:${member}`, orgKey().secret);
        }
        const [row] = await orgRows();
        const changes: Record<string, Partial<typeof connectors.$inferInsert>> = {
          loadedByDid: { loadedByDid: null }, loadedAt: { loadedAt: null },
          revoked: { status: 'revoked' }, 'revoked-at': { revokedAt: new Date() },
          'foreign-owner': { ownerDid: member }, 'wrong-slot': { slot: 'other' },
          expired: { expiresAt: new Date(0) }, 'missing-field': { sealedKeyField: null },
          'foreign-field': { sealedKeyField: `anthropic-api-key:${member}` },
        };
        await database.update(connectors).set(changes[boundary]).where(eq(connectors.id, row.id));
        const before = await permanentState();
        expect((await section('anthropic', 'models')).status).toBe(400);
        expect((await section('anthropic', 'models', 'PUT', { modelId: 'test-model' })).status).toBe(400);
        expect(h.fetch).not.toHaveBeenCalled();
        expect(await permanentState()).toBe(before);
      });
    it.each([
      ['revoked', { status: 'revoked' }],
      ['superseded', { status: 'superseded' }],
      ['revoked-at', { revokedAt: new Date() }],
      ['expired', { expiresAt: new Date(0) }],
      ['one-time', { oneTime: true }],
      ['foreign-field', { field: 'anthropic-api-key:did:imajin:foreign' }],
      ['foreign-recipient', { grantedTo: 'did:imajin:foreign-node' }],
      ['foreign-subject', { subject: 'did:imajin:foreign-owner' }],
      ['bad-signature', { ownerSignature: '00'.repeat(64) }],
      ['bad-wrapped-key', { wrappedKey: '00'.repeat(48) }],
      ['wrong-key-id', { keyId: 'unrelated-key' }],
    ] satisfies [string, Partial<typeof vaultDelegationGrants.$inferInsert>][])(
      'refuses invalid picker grant %s', async (boundary, changes) => {
        await prepare(shape);
        const [row] = await orgRows();
        await database.update(vaultDelegationGrants).set(changes).where(eq(vaultDelegationGrants.field, row.sealedKeyField!));
        const before = await permanentState();
        const expected = ['bad-signature', 'bad-wrapped-key', 'wrong-key-id'].includes(boundary) ? 503 : 400;
        expect((await section('anthropic', 'models')).status).toBe(expected);
        expect((await section('anthropic', 'models', 'PUT', { modelId: 'test-model' })).status).toBe(expected);
        expect(h.fetch).not.toHaveBeenCalled();
        expect(await permanentState()).toBe(before);
      });
    it.each(['missing-entry', 'bad-signer', 'bad-entry-signature', 'wrong-custody-scheme', 'deleted-entry'])(
      'refuses invalid picker vault entry %s', async boundary => {
        await prepare(shape);
        const vaultBefore = structuredClone(h.vault);
        const [row] = await orgRows();
        if (boundary === 'missing-entry') h.vault.entries = h.vault.entries.filter(entry => entry.field !== row.sealedKeyField);
        const entry = h.vault.entries.find(entry => entry.field === row.sealedKeyField);
        if (entry && boundary === 'bad-signer') entry.senderPubkey = generateKeypair().publicKey;
        if (entry && boundary === 'bad-entry-signature') entry.signature = '00'.repeat(64);
        if (entry && boundary === 'wrong-custody-scheme') entry.custodyScheme = 'node-sealed';
        if (entry && boundary === 'deleted-entry') entry.deleted = true;
        const before = await permanentState();
        const expected = ['missing-entry', 'deleted-entry'].includes(boundary) ? 400 : 503;
        expect((await section('anthropic', 'models')).status).toBe(expected);
        expect((await section('anthropic', 'models', 'PUT', { modelId: 'test-model' })).status).toBe(expected);
        expect(h.fetch).not.toHaveBeenCalled();
        expect(await permanentState()).toBe(before);
        h.vault = vaultBefore;
      });
  });
  it('validates model input/probe before saving and sanitizes upstream failures', async () => {
    await prepare();
    for (const input of [{}, { modelId: '' }, { modelId: 42 }]) {
      expect((await section('anthropic', 'models', 'PUT', input)).status).toBe(400);
    }
    expect((await section('anthropic', 'models', 'PUT', undefined, {}, '{bad')).status).toBe(400);
    expect(h.fetch).not.toHaveBeenCalled();
    h.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await section('anthropic', 'models', 'PUT', { modelId: 'retired-test-model' })).status).toBe(422);
    expect(await loadAndUnseal(`anthropic-model-id:${org}`)).toBeUndefined();
    h.fetch.mockRejectedValueOnce(new Error(h.secrets.at(-1)));
    expect((await section('anthropic', 'models')).status).toBe(502);
    h.fetch.mockRejectedValueOnce(new Error(h.secrets.at(-1)));
    expect((await section('anthropic', 'models', 'PUT', { modelId: 'test-model' })).status).toBe(502);
    h.fetch.mockResolvedValueOnce(Response.json({ data: [{ id: 'test-model' }] }));
    h.saveError = true;
    expect((await section('anthropic', 'models', 'PUT', { modelId: 'test-model' })).status).toBe(500);
    h.saveError = false;
  });
  it('loads, rotates and revokes billing independently under the org DID with load provenance', async () => {
    await prepare();
    const inferenceBefore = (await orgRows()).find(row => row.provider === 'anthropic' && row.purpose === 'inference');
    const value = orgKey().secret;
    expect((await section('anthropic', 'billing-key', 'POST', { token: value })).status).toBe(201);
    const read = await section('anthropic', 'billing-key');
    expect(read.body).toMatchObject({ keySealed: true, loadedByDid: member, loadedAt: expect.any(String) });
    const billing = (await orgRows()).find(row => row.provider === 'anthropic' && row.purpose === 'billing')!;
    expect(billing).toMatchObject({ ownerDid: org, loadedByDid: member, loadedAt: expect.any(Date) });
    const [grant] = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.field, billing.sealedKeyField!));
    expect(grant.subject).toBe(org);
    expect((await section('anthropic', 'billing-key', 'POST', { token: orgKey().secret })).status).toBe(201);
    expect((await section('anthropic', 'billing-key', 'DELETE')).status).toBe(200);
    expect((await section('anthropic', 'billing-key')).body.keySealed).toBe(false);
    expect((await orgRows()).find(row => row.provider === 'anthropic' && row.purpose === 'inference')).toEqual(inferenceBefore);
    expect((await orgRows()).find(row => row.provider === 'anthropic' && row.purpose === 'billing')?.status).toBe('revoked');
  });
  it('does not report a legacy billing credential loaded without its load record', async () => {
    await prepare();
    expect((await section('anthropic', 'billing-key', 'POST', { token: orgKey().secret })).status).toBe(201);
    await database.update(connectors).set({ loadedAt: null }).where(eq(connectors.purpose, 'billing'));
    expect((await section('anthropic', 'billing-key')).body).toMatchObject({ keySealed: false });
  });
  it.each([{}, { token: '' }, { token: 42 }])('refuses invalid org billing input %# without custody writes', async input => {
    await prepare();
    const before = await permanentState();
    expect((await section('anthropic', 'billing-key', 'POST', input)).status).toBe(400);
    expect(await permanentState()).toBe(before);
  });
  it('reads, saves and clears Warp settings for the acting org, retaining signed vault history', async () => {
    await prepare();
    expect((await section('warp', 'settings')).body).toEqual({ environmentId: null });
    expect((await section('warp', 'settings', 'PUT', { environmentId: 'org-environment', did: member })).status).toBe(200);
    expect((await section('warp', 'settings')).body).toEqual({ environmentId: 'org-environment' });
    expect(await loadAndUnseal(`warp-environment-id:${member}`)).toBeUndefined();
    expect((await section('warp', 'settings', 'DELETE')).status).toBe(200);
    expect((await section('warp', 'settings')).body).toEqual({ environmentId: null });
    expect(await vaultService.getHistory(`warp-environment-id:${org}`)).toHaveLength(2);
  });
  it.each([{}, { environmentId: '' }, { environmentId: 'not valid' }, { environmentId: 'x'.repeat(65) }, { environmentId: 42 }])(
    'refuses invalid org environment input %#', async input => {
      await prepare();
      const before = await permanentState();
      expect((await section('warp', 'settings', 'PUT', input)).status).toBe(400);
      expect(await permanentState()).toBe(before);
    });
  it.each(['member', 'maintainer', 'agent', 'removed', 'restricted', 'suspended-org', 'suspended-actor', 'foreign-org',
    'missing-org', 'personal', 'delegated', 'agent-session', 'agent-in-db', 'no-act-as', 'session-member', 'unauthenticated'])(
    'denies %s before any provider action, read, unseal or mutation', async boundary => {
      await prepare();
      await changeOrgBoundary(boundary);
      const before = await permanentState();
      const read = vi.spyOn(vaultService, 'get');
      try {
        for (const [provider, name] of [['anthropic', 'models'], ['anthropic', 'billing-key'], ['anthropic', 'scopes'], ['warp', 'settings']]) {
          for (const method of ['GET', 'PUT', 'POST', 'DELETE']) {
            expect((await section(provider, name, method, method === 'GET' ? undefined : {})).status)
              .toBe(boundary === 'unauthenticated' ? 401 : 403);
          }
        }
        expect(read).not.toHaveBeenCalled();
        expect(h.fetch).not.toHaveBeenCalled();
        expect(await permanentState()).toBe(before);
      } finally { read.mockRestore(); }
    });
  it.each(['x-app-did', 'x-app-authorization', 'x-acting-for', 'authorization'])('refuses app/delegated context %s on management routes', async header => {
    await prepare();
    expect((await section('anthropic', 'models', 'GET', undefined, { [header]: org })).status).toBe(403);
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it('keeps personal routes personal and refuses the org-only route without acting-as', async () => {
    const value = orgKey().secret;
    expect((await call(sealAnthropicToken, 'POST', { token: value })).status).toBe(201);
    h.fetch.mockResolvedValue(Response.json({ data: [{ id: 'personal-model', display_name: 'Personal model' }] }));
    expect((await call(PERSONAL_MODELS)).status).toBe(200);
    expect((await call(PERSONAL_BILLING, 'POST', { token: orgKey().secret })).status).toBe(201);
    expect((await section('anthropic', 'models')).status).toBe(403);
    expect(await orgRows()).toHaveLength(0);
  });
  it('refuses unsupported sections/providers/methods without inventing a personal fallback', async () => {
    await prepare();
    expect((await section('openai', 'models')).status).toBe(404);
    expect((await section('anthropic', 'unknown')).status).toBe(404);
    expect((await section('anthropic', 'models', 'DELETE')).status).toBe(405);
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it.each([null, [], true, 42, 'not-an-object'])('refuses invalid management body shape %# before any provider operation', async input => {
    await prepare();
    const before = await permanentState();
    for (const [provider, name, method] of [
      ['anthropic', 'models', 'PUT'], ['anthropic', 'billing-key', 'POST'],
      ['anthropic', 'scopes', 'POST'], ['warp', 'settings', 'PUT'],
    ]) expect((await section(provider, name, method, input)).status).toBe(400);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(await permanentState()).toBe(before);
  });
  it('refuses oversized and absent management bodies without echoing or writing', async () => {
    await prepare();
    const before = await permanentState();
    expect((await section('anthropic', 'billing-key', 'POST', { token: 'x'.repeat(17000) })).status).toBe(413);
    expect((await section('warp', 'settings', 'PUT')).status).toBe(400);
    expect(await permanentState()).toBe(before);
  });
});

describe('personal external MCP: real SQL, signatures and vault crypto', () => {
  it('returns 429 over the member limit without upstream, transactions or permanent writes, then recovers', async () => {
    await connect();
    for (let i = 0; i < EXTERNAL_MCP_MEMBER_LIMIT; i++) {
      expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
    }
    expect((await expectAdmissionRefused(429)).body).toEqual({ error: 'External MCP rate limit exceeded' });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_001);
    try { expect((await call(RPC, 'POST', rpcCall())).status).toBe(200); }
    finally { vi.mocked(Date.now).mockRestore(); }
  });
  it('aggregates the app limit across consenting members with no permanent writes on 429', async () => {
    await connect(); await installApp();
    const headers = { authorization: 'Bearer FAKE_APP_TOKEN' };
    const initialMember = member;
    for (let i = 0; i <= EXTERNAL_MCP_APP_LIMIT / EXTERNAL_MCP_MEMBER_LIMIT; i++) {
      const target = i === 0 ? initialMember : `did:imajin:appquota${sequence}m${i}`;
      if (i > 0) {
        await database.insert(identities).values({ id: target, publicKey: keys.publicKey, scope: 'actor' });
        h.identity = { id: target, scope: 'actor', subtype: 'human' };
        expect((await connect(false)).status).toBe(201);
        await database.insert(channelLinks).values({
          id: `quota_${sequence}_${i}`, channel: 'app', channelUid: target, did: target, appDid,
          status: 'active', scopes: [EXTERNAL_MCP_SCOPE],
        });
      }
      const input = { ...rpcCall(), memberDid: target };
      if (i === EXTERNAL_MCP_APP_LIMIT / EXTERNAL_MCP_MEMBER_LIMIT) {
        expect((await expectAdmissionRefused(429, headers, input)).body).toEqual({ error: 'External MCP rate limit exceeded' });
      } else {
        for (let j = 0; j < EXTERNAL_MCP_MEMBER_LIMIT; j++) {
          expect((await call(RPC, 'POST', input, headers)).status).toBe(200);
        }
      }
    }
    expect(h.fetch).toHaveBeenCalledTimes(EXTERNAL_MCP_APP_LIMIT * 3);
  });
  it('caps global in-flight calls at 4 with no writes on 503 and releases capacity after upstream failure', async () => {
    await connect();
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    h.fetch.mockImplementation(async () => {
      await gate;
      throw new Error('Synthetic upstream failure');
    });
    const pending = Array.from({ length: EXTERNAL_MCP_IN_FLIGHT_LIMIT }, () => call(RPC, 'POST', rpcCall()));
    try {
      await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(EXTERNAL_MCP_IN_FLIGHT_LIMIT));
      expect(h.openTransactions).toBe(0);
      expect((await expectAdmissionRefused(503)).body).toEqual({ error: 'External MCP capacity unavailable' });
    } finally {
      unblock();
      expect((await Promise.all(pending)).every(result => result.status === 502)).toBe(true);
    }
    const next = await call(RPC, 'POST', rpcCall());
    expect(next.status).toBe(502);
    expect(h.fetch).toHaveBeenCalledTimes(EXTERNAL_MCP_IN_FLIGHT_LIMIT + 1);
  });
  it('disconnect completes while an admitted network call is pending and rejects subsequent calls', async () => {
    await connect();
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    h.fetch.mockImplementation(async (_url, options) => {
      expect(h.openTransactions).toBe(0);
      await gate;
      const message = JSON.parse(options.body);
      if (message.method === 'initialize') return rpcResponse(1, { protocolVersion: '2025-06-18' });
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return rpcResponse(2, { content: [] });
    });
    const pending = call(RPC, 'POST', rpcCall());
    try {
      await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
      expect((await call(DELETE, 'DELETE')).status).toBe(200);
      expect((await call(RPC, 'POST', rpcCall())).status).toBe(403);
      expect(h.fetch).toHaveBeenCalledTimes(1);
    } finally {
      unblock();
      expect((await pending).status).toBe(200);
    }
  });
  it('reconnect leaves only the new readable sealed key and tombstones the old field with retained grant history', async () => {
    await connect();
    const [before] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    expect((await connect()).status).toBe(201);
    const [after] = await database.select().from(connectors).where(eq(connectors.id, before.id));
    expect(after.sealedKeyField).not.toBe(before.sealedKeyField);
    expect(await vaultService.get(before.sealedKeyField!)).toBeUndefined();
    expect(await vaultService.get(after.sealedKeyField!)).toBeDefined();
    const activeFields = (await vaultService.list()).filter(entry => entry.field.endsWith(`:${member}`));
    expect(activeFields.map(entry => entry.field)).toEqual([after.sealedKeyField]);
    const history = await vaultService.getHistory(before.sealedKeyField!);
    expect(history[0]).toMatchObject({ deleted: true, previousCid: history[1].cid });
    const [retired] = await database.select().from(vaultDelegationGrants)
      .where(eq(vaultDelegationGrants.field, before.sealedKeyField!));
    expect(retired).toMatchObject({ status: 'revoked', wrappedKey: '', wrappedNonce: '' });
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
  });
  it('connects under member custody, injects on every hop, and logs member/org without key or arguments', async () => {
    expect((await connect()).status).toBe(201);
    const status = await call(GET);
    expect(status.body).toEqual({ provider: 'postman', connected: true, orgContextDid: org });
    expect(requireAuth).toHaveBeenCalledWith(expect.anything(), { sessionOnly: true, service: 'connections' });
    const result = await call(RPC, 'POST', rpcCall());
    expect(result.status).toBe(200);
    expect(result.body.result.content[0].text).toContain('Bedrock');
    expect(h.fetch).toHaveBeenCalledTimes(3);
    for (const [url, options] of h.fetch.mock.calls) {
      expect(url).toBe(POSTMAN_MCP_URL);
      expect(options).toMatchObject({ redirect: 'error', cache: 'no-store' });
      expect(options.headers.Authorization).toBe(`Bearer ${h.secrets[0]}`);
      expect(options.body.includes(h.secrets[0])).toBe(false);
    }
    const [row] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    const [grant] = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.field, row.sealedKeyField!));
    expect(grant.subject).toBe(member);
    expect(grant).toMatchObject({ grantedTo: h.nodeDid, status: 'active' });
    const logs = await database.select().from(attestations).where(eq(attestations.subjectDid, member));
    expect(logs).toHaveLength(2);
    expect(logs[1].payload).toMatchObject({ action: 'call', memberDid: member, orgContextDid: org, tool: 'getCollections' });
    expect(logs[1].payload).not.toHaveProperty('arguments');
    expect(crypto.verifySync(logs[1].signature, canonicalize({
      subject_did: member, type: logs[1].type, context_id: logs[1].contextId,
      context_type: logs[1].contextType, payload: logs[1].payload, issued_at: logs[1].issuedAt.getTime(),
    }), keys.publicKey)).toBe(true);
    expect(result.headers.get('cache-control')).toBe('no-store');
  });
  it('refuses raw-key fetch via all generic vault paths even for the custody grantee', async () => {
    await connect();
    const [row] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    const [grant] = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.field, row.sealedKeyField!));
    expect(await fetchGrantSecret({ grantId: grant.id, granteeDid: h.nodeDid })).toEqual({ status: 'not_grantee' });
    await expect(loadAndUnseal(row.sealedKeyField!)).rejects.toThrow();
    await expect(loadAndUnsealByGrantee(row.sealedKeyField!, h.nodeDid)).rejects.toThrow();
    const renewable = await listRenewableGrants({ nodeDid: h.nodeDid });
    expect(renewable.some(item => item.field === row.sealedKeyField)).toBe(false);
  });
  it('disconnect tombstones the vault key, erases wrapped custody, keeps rows and denies future calls', async () => {
    await connect();
    const [before] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    expect((await call(DELETE, 'DELETE')).body).toEqual({ disconnected: true });
    const [after] = await database.select().from(connectors).where(eq(connectors.id, before.id));
    expect(after.status).toBe('revoked');
    const [grant] = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.field, before.sealedKeyField!));
    expect(grant).toMatchObject({ status: 'revoked', wrappedKey: '', wrappedNonce: '' });
    expect(h.vault.entries.find(entry => entry.field === before.sealedKeyField && entry.deleted)).toBeDefined();
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(403);
    expect(h.fetch).not.toHaveBeenCalled();
    expect((await call(GET)).body.connected).toBe(false);
    expect((await connect()).status).toBe(201);
    const [reconnected] = await database.select().from(connectors).where(eq(connectors.id, before.id));
    expect(reconnected.sealedKeyField).not.toBe(before.sealedKeyField);
  });
  it('records failed upstream calls without persisting or echoing provider errors', async () => {
    await connect();
    h.fetch.mockRejectedValue(new Error(h.secrets[0]));
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(502);
    const logs = await database.select().from(attestations).where(eq(attestations.subjectDid, member));
    expect(logs).toHaveLength(2);
  });
  it('fails closed on vault write failure and preserves the existing connection', async () => {
    await connect();
    const [before] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    h.saveError = true;
    expect((await connect()).status).toBe(503);
    expect(await database.select().from(connectors).where(eq(connectors.ownerDid, member))).toEqual([before]);
    h.saveError = false;
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
  });
  it('supports an untagged personal connection and a no-op disconnect', async () => {
    expect((await call(DELETE, 'DELETE')).body).toEqual({ disconnected: true });
    expect((await call(GET)).body.connected).toBe(false);
    expect((await connect(false)).body.orgContextDid).toBeNull();
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
  });
  it.each(['removed-member', 'suspended-org', 'suspended-member', 'revoked-connection', 'expired-custody', 'revoked-custody'])(
    'rechecks %s on every call', async boundary => {
      await connect();
      if (boundary === 'removed-member') await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, member));
      if (boundary === 'suspended-org') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, org));
      if (boundary === 'suspended-member') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, member));
      if (boundary === 'revoked-connection') await database.update(connectors).set({ status: 'revoked' }).where(eq(connectors.ownerDid, member));
      if (boundary.endsWith('custody')) await database.update(vaultDelegationGrants)
        .set(boundary === 'expired-custody' ? { expiresAt: new Date(0) } : { status: 'revoked' })
        .where(eq(vaultDelegationGrants.subject, member));
      expect((await call(RPC, 'POST', rpcCall())).status).toBe(403);
      expect(h.fetch).not.toHaveBeenCalled();
    });
  it.each([true, false])('allows a consenting live app, service=%s, without giving it the key', async service => {
    await connect(); await installApp(service);
    expect((await call(RPC, 'POST', { ...rpcCall(), memberDid: member }, { authorization: 'Bearer FAKE_APP_TOKEN' })).status).toBe(200);
    expect(requireAppAuth).toHaveBeenCalledWith(expect.anything(), { scope: EXTERNAL_MCP_SCOPE, service: 'connections', allowMemberActAs: true });
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });
  it.each(['no-consent', 'revoked-consent', 'dropped-scope', 'inactive-app', 'no-approval', 'wrong-member'])(
    'refuses app boundary %s', async boundary => {
      await connect(); await installApp(true, boundary !== 'no-consent');
      if (boundary === 'revoked-consent') await database.update(channelLinks).set({ revokedAt: new Date() }).where(eq(channelLinks.did, member));
      if (boundary === 'dropped-scope') await database.update(channelLinks).set({ scopes: [] }).where(eq(channelLinks.did, member));
      if (boundary === 'inactive-app') await database.update(registryApps).set({ status: 'revoked' }).where(eq(registryApps.appDid, appDid));
      if (boundary === 'no-approval') await database.update(registryApps).set({ approvedServiceScopes: [] }).where(eq(registryApps.appDid, appDid));
      const selected = boundary === 'wrong-member' ? org : member;
      expect((await call(RPC, 'POST', { ...rpcCall(), memberDid: selected }, { authorization: 'Bearer FAKE_APP_TOKEN' })).status).toBe(403);
      expect(h.fetch).not.toHaveBeenCalled();
    });
  it('never permits org act-as, agents or delegated apps to connect or disconnect a personal key', async () => {
    for (const identity of [{ ...h.identity, actingAs: org }, { ...h.identity, actingFor: member },
      { ...h.identity, subtype: 'agent' }, { ...h.identity, scope: 'business' }]) {
      h.identity = identity;
      expect((await connect()).status).toBe(403);
      expect((await call(DELETE, 'DELETE')).status).toBe(403);
    }
    h.authError = true;
    expect((await call(GET)).status).toBe(401);
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(401);
  });
  it('does not fall back to a session when app authentication fails or selector disagrees', async () => {
    await connect(); h.appError = true;
    expect((await call(RPC, 'POST', rpcCall(), { authorization: 'Bearer FAKE_APP_TOKEN' })).status).toBe(403);
    h.appError = false; await installApp(false);
    expect((await call(RPC, 'POST', { ...rpcCall(), memberDid: org }, { 'x-app-did': appDid })).status).toBe(403);
    expect((await call(RPC, 'POST', { ...rpcCall(), memberDid: org })).status).toBe(403);
    h.app!.isServiceToken = true;
    expect((await call(RPC, 'POST', rpcCall(), { authorization: 'Bearer FAKE_APP_TOKEN' })).status).toBe(403);
  });
  it.each(['createCollection', 'putEnvironment', 'runCollection', 'sendRequest', 'getUnknown', '__proto__'])(
    'refuses %s before unseal or any network access', async name => {
      await connect();
      const result = await call(RPC, 'POST', rpcCall(name, {}));
      expect(result.status).toBe(403);
      expect(result.body.error).toContain('read-only');
      expect(h.fetch).not.toHaveBeenCalled();
    });
  it.each([null, [], { secret: '' }, { secret: 'bad\nheader' }, { secret: 'fake', url: 'http://localhost' },
    { secret: 'fake', orgContextDid: 'not-a-did' }])('rejects invalid connection input %j', async input => {
      expect((await call(POST, 'POST', input)).status).toBe(400);
    });
  it('bounds and validates bodies without echoing them; handles CORS preflight', async () => {
    expect((await call(POST, 'POST', undefined, {}, '{bad')).status).toBe(400);
    expect((await call(POST, 'POST', { secret: 'x'.repeat(17000) })).status).toBe(413);
    expect((await call(POST, 'POST')).status).toBe(400);
    expect((await call(RPC, 'POST', { ...rpcCall(), memberDid: 123 })).status).toBe(400);
    for (const handler of [OPTIONS, RPC_OPTIONS]) {
      expect((await handler(new NextRequest('https://kernel.test', { method: 'OPTIONS' }))).status).toBe(204);
    }
  });
  it('refuses invalid org context and Tier 1 before sealing', async () => {
    expect((await call(POST, 'POST', { secret: 'FAKE_NOT_VALID', orgContextDid: 'did:imajin:unknown' })).status).toBe(403);
    vi.stubEnv('VAULT_OWNER_X_PUB', 'fake-public'); vi.stubEnv('VAULT_OWNER_ED_PUB', 'fake-public');
    expect((await connect()).status).toBe(409);
  });
  it('enforces policy even when a kernel caller skips the route validator', async () => {
    await expect(async () => invokeExternalMcp({ memberDid: member }, rpcCall('runCollection') as never)).rejects.toThrow('Tool refused');
    expect(parseExternalMcpCall(rpcCall()).params?.name).toBe('getCollections');
    expect(() => connectExternalMcp(member, { secret: 'fake', orgContextDid: 'did:imajin:fake' })).toThrow('Invalid organization');
    await disconnectExternalMcp(member);
  });
});

describe('org-admin suspension (#3167)', () => {
  const admin = () => `did:imajin:admin${sequence}`;
  async function asAdmin(role = 'admin', allowedServices: string[] | null = null) {
    await database.insert(identityMembers).values({
      id: `admin_${sequence}`, identityDid: org, memberDid: admin(), role, allowedServices,
    });
    h.identity = { id: admin(), scope: 'actor', subtype: 'human', actingAs: org, actingAsRole: 'admin' };
  }
  const asMember = () => { h.identity = { id: member, scope: 'actor', subtype: 'human' }; };
  async function connectionRow(provider?: string) {
    const rows = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    return rows.find(row => provider === undefined || row.provider === provider)!;
  }
  async function change(target: { connectionId: string } | { provider: string }, action = 'suspend', reason = 'Organization policy') {
    return call(ORG_CHANGE, 'POST', { ...target, action, reason });
  }
  async function orgEvents() { return database.select().from(orgConnectionEvents).where(eq(orgConnectionEvents.orgDid, org)); }
  const unavailable = { error: 'No active personal external MCP connection or grant' };

  it('suspends/resumes one member connection without changing custody; next MCP call refuses before vault read', async () => {
    await connect();
    const before = await connectionRow();
    const vaultBefore = JSON.stringify(h.vault);
    const grantsBefore = await database.select().from(vaultDelegationGrants);
    await asAdmin();
    expect((await change({ connectionId: before.id })).status).toBe(200);
    expect((await connectionRow()).orgSuspendedAt).toBeInstanceOf(Date);
    const get = vi.spyOn(vaultService, 'get');
    asMember();
    expect(await call(RPC, 'POST', rpcCall())).toMatchObject({ status: 403, body: unavailable });
    expect(await discoveryExternalConnection({
      ownerDid: member, caller: { actorDid: member },
    }, { provider: 'external-mcp-postman', scope: EXTERNAL_MCP_SCOPE }, 'mcp')).toMatchObject({
      ownerDid: member, usable: false, reason: { code: 'connection_suspended' },
      fix: { href: '/auth/members', actingDid: org },
    });
    expect(get).not.toHaveBeenCalled();
    get.mockRestore();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(h.vault)).toBe(vaultBefore);
    expect(await database.select().from(vaultDelegationGrants)).toEqual(grantsBefore);
    h.identity = { id: admin(), scope: 'actor', subtype: 'human', actingAs: org, actingAsRole: 'admin' };
    expect((await change({ connectionId: before.id }, 'resume', 'Approved again')).status).toBe(200);
    asMember();
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
    const events = await orgEvents();
    expect(events.map(event => event.action)).toEqual(['suspend', 'resume']);
    for (const event of events) {
      expect(event).toMatchObject({ actorDid: admin(), memberDid: member, orgDid: org, provider: before.provider });
      const [attestation] = await database.select().from(attestations).where(eq(attestations.id, event.attestationId));
      const signed = canonicalize({
        subject_did: attestation.subjectDid, type: attestation.type, context_id: attestation.contextId,
        context_type: attestation.contextType, payload: attestation.payload, issued_at: attestation.issuedAt.getTime(),
      });
      expect(crypto.verifySync(attestation.signature, signed, keys.publicKey)).toBe(true);
      expect(attestation.payload).toMatchObject({ actorDid: admin(), reason: event.reason });
    }
  });

  it('service suspension catches later connections and personal use of the same sealed key remains untouched', async () => {
    await connect();
    const row = await connectionRow();
    await asAdmin();
    expect((await change({ provider: row.provider })).status).toBe(200);
    asMember();
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(403);
    // Untag the same row without rotating its sealed key: this is personal use.
    await database.update(connectors).set({ orgContextDid: null }).where(eq(connectors.id, row.id));
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
    expect((await connectionRow()).sealedKeyField).toBe(row.sealedKeyField);
    expect((await connect()).status).toBe(201);
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(403);
    const later = `did:imajin:later${sequence}`;
    await database.insert(identities).values({ id: later, publicKey: keys.publicKey, scope: 'actor' });
    await database.insert(identityMembers).values({ identityDid: org, memberDid: later, role: 'member' });
    h.identity = { id: later, scope: 'actor', subtype: 'human' };
    expect((await connect()).status).toBe(201);
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(403);
    expect((await orgEvents())[0]).toMatchObject({ memberDid: null, provider: row.provider, actorDid: admin() });
  });

  it('refuses both proxy paths generically and service resume does not clear an individual suspension', async () => {
    await connect(); await installUpstream();
    const postman = await connectionRow('external-mcp-postman');
    const upstream = await connectionRow(upstreamProvider(declaration()));
    await asAdmin();
    expect((await change({ connectionId: postman.id })).status).toBe(200);
    expect((await change({ connectionId: upstream.id })).status).toBe(200);
    expect((await change({ provider: upstream.provider })).status).toBe(200);
    expect((await change({ provider: upstream.provider }, 'resume')).status).toBe(200);
    asMember();
    expect(await call(RPC, 'POST', rpcCall())).toMatchObject({ status: 403, body: unavailable });
    expect((await expectUpstreamRefused(403)).body).toEqual(unavailable);
    expect(h.fetch).not.toHaveBeenCalled(); expect(h.upstream).not.toHaveBeenCalled();
  });

  it('membership removal persists suspensions, actor/reason and logs; re-add/reconnect does not resume', async () => {
    await connect(); await installUpstream();
    await database.insert(connectors).values({
      id: `personal_${sequence}`, ownerDid: member, provider: 'personal-fixture', slot: 'primary',
      channel: 'fixture', connectorDid: h.nodeDid, orgContextDid: null,
    });
    await asAdmin('owner');
    await removeGroupController(org, { id: admin() }, member);
    const events = await orgEvents();
    expect(events).toHaveLength(2);
    expect(events.every(event => event.actorDid === admin() && event.memberDid === member
      && event.reason === 'Organization membership removed')).toBe(true);
    const rows = (await database.select().from(connectors).where(eq(connectors.ownerDid, member)))
      .filter(row => row.orgContextDid === org);
    expect(rows.every(row => row.orgSuspendedAt)).toBe(true);
    expect((await connectionRow('personal-fixture')).orgSuspendedAt).toBeNull();
    await database.update(identityMembers).set({ removedAt: null }).where(eq(identityMembers.memberDid, member));
    asMember();
    expect((await connect()).status).toBe(201);
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(403);
    await expectUpstreamRefused(403);
    h.identity = { id: admin(), scope: 'actor', subtype: 'human', actingAs: org, actingAsRole: 'admin' };
    for (const row of rows) expect((await change({ connectionId: row.id }, 'resume')).status).toBe(200);
    asMember();
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    expect(await orgEvents()).toHaveLength(4);
  });
  it('suspends and resumes an app-upstream service before vault access and retains policy/history on replayed migration', async () => {
    await installUpstream();
    const row = await connectionRow();
    await asAdmin();
    expect((await change({ provider: row.provider })).status).toBe(200);
    const events = await orgEvents();
    const migration = readFileSync('migrations/0228_org_connection_suspensions.sql', 'utf8');
    await client.exec(migration);
    expect(await orgEvents()).toEqual(events);
    const get = vi.spyOn(vaultService, 'get');
    await expectUpstreamRefused(403);
    expect(get).not.toHaveBeenCalled();
    get.mockRestore();
    expect((await change({ provider: row.provider }, 'resume')).status).toBe(200);
    asMember();
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    expect(await orgEvents()).toHaveLength(2);
  });

  it('isolates org policies and rejects personal/foreign connection targets without leaking custody metadata', async () => {
    await connect(false);
    const row = await connectionRow();
    await asAdmin();
    expect((await change({ connectionId: row.id })).status).toBe(404);
    expect((await change({ connectionId: 'conn_foreign' })).status).toBe(404);
    expect((await change({ provider: row.provider })).status).toBe(200);
    const status = await call(ORG_STATUS);
    expect(status.body.connections).toEqual([]);
    expect(JSON.stringify(status.body)).not.toContain('sealedKeyField');
    await database.update(connectors).set({ orgContextDid: `${org}other` }).where(eq(connectors.id, row.id));
    await database.insert(identities).values({ id: `${org}other`, publicKey: keys.publicKey, scope: 'business' });
    await database.insert(identityMembers).values({ identityDid: `${org}other`, memberDid: member, role: 'member' });
    asMember();
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
  });

  it.each(['member', 'maintainer', 'agent'])('returns 403 for live %s despite stale admin claims', async role => {
    await asAdmin(role);
    expect((await call(ORG_STATUS)).status).toBe(403);
    expect((await change({ provider: 'external-mcp:postman' })).status).toBe(403);
    expect(await orgEvents()).toHaveLength(0);
  });
  it.each(['personal', 'delegated', 'agent', 'removed', 'restricted', 'suspended-org', 'not-org', 'unknown-org'])('rejects the %s admin boundary', async boundary => {
    await asAdmin();
    if (boundary === 'personal') delete h.identity.actingAs;
    if (boundary === 'delegated') h.identity.actingFor = org;
    if (boundary === 'agent') h.identity.subtype = 'agent';
    if (boundary === 'removed') await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, admin()));
    if (boundary === 'restricted') await database.update(identityMembers).set({ allowedServices: ['pay'] }).where(eq(identityMembers.memberDid, admin()));
    if (boundary === 'suspended-org') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, org));
    if (boundary === 'not-org') await database.update(identities).set({ scope: 'actor' }).where(eq(identities.id, org));
    if (boundary === 'unknown-org') h.identity.actingAs = 'did:imajin:missing';
    expect((await call(ORG_STATUS)).status).toBe(403);
    expect((await change({ provider: 'external-mcp:postman' })).status).toBe(403);
    expect(await orgEvents()).toHaveLength(0);
  });

  it.each([null, [], {}, { action: 'delete', reason: 'Policy', provider: 'postman' },
    { action: 'suspend', reason: '', provider: 'postman' }, { action: 'resume', reason: ' ', provider: 'postman' },
    { action: 'suspend', reason: 'x'.repeat(501), provider: 'postman' }, { action: 'suspend', reason: 1, provider: 'postman' },
    { action: 'suspend', reason: 'Policy' }, { action: 'suspend', reason: 'Policy', provider: 'a', connectionId: 'b' },
    { action: 'suspend', reason: 'Policy', provider: '' }, { action: 'suspend', reason: 'Policy', provider: ' a ' },
    { action: 'suspend', reason: 'Policy', provider: 'a'.repeat(257) }, { action: 'suspend', reason: 'Policy', provider: 1 },
    { action: 'suspend', reason: 'Policy', provider: 'postman', orgDid: 'spoof' },
  ])('refuses malformed admin input %j', async raw => {
    await asAdmin();
    expect((await call(ORG_CHANGE, 'POST', raw)).status).toBe(400);
    expect(await orgEvents()).toHaveLength(0);
  });
  it('requires a session, handles invalid JSON and rolls back suspension/removal if signed history fails', async () => {
    await connect(); await asAdmin('owner');
    const row = await connectionRow();
    h.authError = true;
    expect((await call(ORG_STATUS)).status).toBe(401);
    expect((await change({ connectionId: row.id })).status).toBe(401);
    h.authError = false;
    expect((await call(ORG_CHANGE, 'POST', undefined, {}, '{')).status).toBe(400);
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    expect((await change({ connectionId: row.id })).status).toBe(503);
    await expect(removeGroupController(org, { id: admin() }, member)).rejects.toThrow();
    expect((await connectionRow()).orgSuspendedAt).toBeNull();
    expect(await orgEvents()).toHaveLength(0);
    const memberships = await database.select().from(identityMembers).where(eq(identityMembers.memberDid, member));
    expect(memberships[0].removedAt).toBeNull();
    expect(requireAuth).toHaveBeenCalledWith(expect.anything(), { service: 'auth', sessionOnly: true });
  });
});

describe('read-only connector discovery matches actual call authorization (#3256)', () => {
  const postman = { provider: 'external-mcp-postman', scope: EXTERNAL_MCP_SCOPE, service: 'connections' };
  const warp = { provider: 'warp', scope: 'warp:dispatch', service: 'warp' };
  const agentDid = () => `${member}agent`;

  async function discover(context: InferenceAuthContext, target = postman, family: 'mcp' | 'http' = 'mcp') {
    const before = await permanentState();
    const blocked = () => { throw new Error('Discovery must not fetch, peek or unseal a credential'); };
    const get = vi.spyOn(vaultService, 'get').mockImplementation(blocked);
    const peek = vi.spyOn(vaultService, 'peek').mockImplementation(blocked);
    try {
      const row = await discoveryExternalConnection(context, target, family);
      expect(get).not.toHaveBeenCalled();
      expect(peek).not.toHaveBeenCalled();
      expect(h.fetch).not.toHaveBeenCalled();
      expect(h.upstream).not.toHaveBeenCalled();
      expect(await permanentState()).toBe(before);
      const serialized = JSON.stringify(row);
      expect(serialized).not.toMatch(/sealedKeyField|custodyId|wrappedKey|wrappedNonce|ownerSignature|upstreamBinding/);
      for (const value of h.secrets) expect(serialized).not.toContain(value);
      h.outputs.push(row);
      return row;
    } finally { get.mockRestore(); peek.mockRestore(); }
  }

  async function assignAgent(principalDid: string, subtype = 'agent') {
    await database.insert(identities).values({
      id: agentDid(), publicKey: keys.publicKey, scope: 'actor', subtype,
    });
    await database.insert(identityMembers).values({
      identityDid: principalDid, memberDid: agentDid(), role: 'agent',
      allowedServices: ['connections', 'warp'],
    });
  }

  async function orgWarpGrant() {
    await asOrg();
    const input = orgKey();
    expect((await orgRequest('POST', 'warp', input)).status).toBe(201);
    await assignAgent(org);
    // Reproduce a capability-granted agent, not bootstrap membership authority.
    await database.update(identityMembers).set({ removedAt: new Date() })
      .where(eq(identityMembers.memberDid, agentDid()));
    const grantId = `warp-grant-${sequence}`;
    await database.insert(delegationGrants).values({
      id: grantId, agentDid: agentDid(), delegatorDid: org, audience: { type: 'all' },
      connectionPins: null, expiresAt: new Date(Date.now() + 60_000),
    });
    await database.insert(delegationGrantCapabilities).values({
      id: `warp-cap-${sequence}`, grantId, capability: 'warp:dispatch',
    });
    // The loading admin also owns a different, fully usable Warp primary.
    const personal = orgKey().secret;
    await sealAndGrantStaticSecret(warpKeyField(member), personal, {
      principalDid: member, granteeDid: WARP_CONNECTOR_DID,
    });
    await database.insert(connectors).values({
      id: `personal-warp-${sequence}`, ownerDid: member, provider: 'warp', channel: 'warp',
      connectorDid: WARP_CONNECTOR_DID, slot: 'primary', sealedKeyField: warpKeyField(member),
      scopes: ['warp:dispatch'],
    });
    await database.insert(channelLinks).values({
      id: `personal-warp-scope-${sequence}`, channel: 'warp', channelUid: member, did: member,
      appDid: WARP_CONNECTOR_DID, scopes: ['warp:dispatch'], status: 'active',
    });
    const context: InferenceAuthContext = {
      ownerDid: agentDid(), appDid: agentDid(), caller: { actorDid: agentDid() },
      toolAuth: { scopes: ['warp:dispatch'], serviceToken: false },
    };
    return { grantId, context, orgHash: credentialHash(input.secret), personalHash: credentialHash(personal) };
  }

  it.each([false, true])('delegated Warp status and real dispatch select only org primary (acting-as: %s)', async actingAs => {
    const { context, orgHash, personalHash } = await orgWarpGrant();
    if (actingAs) context.caller!.actingAs = org;
    const before = await permanentState();
    const get = vi.spyOn(vaultService, 'get');
    const peek = vi.spyOn(vaultService, 'peek');
    try {
      const rows = await listDiscoveryDelegatedConnectors(context);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: 'warp', grantorDid: org, ownerDid: org, slot: 'primary', authority: 'org-held',
        grantStatus: 'granted', usable: true, configured: true, credentialStatus: 'not-probed',
      });
      h.outputs.push(rows);
      expect(get).not.toHaveBeenCalled();
      expect(peek).not.toHaveBeenCalled();
      expect(await permanentState()).toBe(before);
    } finally { get.mockRestore(); peek.mockRestore(); }
    vi.stubEnv('WARP_API_BASE_URL', 'https://warp.test/api/v1');
    h.fetch.mockImplementationOnce(async (url, options) => {
      expect(url).toBe('https://warp.test/api/v1/agent/run');
      expect(h.openTransactions).toBe(0);
      const bearer = new Headers(options.headers).get('authorization')!.slice(7);
      expect(credentialHash(bearer)).toBe(orgHash);
      expect(credentialHash(bearer)).not.toBe(personalHash);
      return Response.json({ run_id: `org-run-${sequence}`, state: 'QUEUED' });
    });
    const result = await dispatchAgentRun(org, { prompt: 'Org Warp regression', environmentId: 'test-env' }, {
      actorDid: agentDid(), actingFor: org,
    });
    h.outputs.push(result);
    expect(result.runId).toBe(`org-run-${sequence}`);
    expect(h.publish).toHaveBeenCalledWith('warp.agent.dispatched', expect.objectContaining({
      issuer: org, subject: org, payload: expect.objectContaining({ principalDid: org, actorDid: agentDid() }),
    }));
    expect(credentialHash(await requireAgentKey(member))).toBe(personalHash);
  });

  it.each(['revoked-grant', 'expired-grant', 'revoked-custody', 'missing-org-key', 'service-not-allowed'])(
    'delegated org Warp refuses %s and never falls back to the admin primary', async boundary => {
      const { context, grantId, personalHash } = await orgWarpGrant();
      if (boundary === 'revoked-grant') await database.update(delegationGrants).set({ status: 'revoked', revokedAt: new Date() })
        .where(eq(delegationGrants.id, grantId));
      if (boundary === 'expired-grant') await database.update(delegationGrants).set({ expiresAt: new Date(0) })
        .where(eq(delegationGrants.id, grantId));
      if (boundary === 'revoked-custody') await database.update(vaultDelegationGrants).set({ status: 'revoked', revokedAt: new Date() })
        .where(eq(vaultDelegationGrants.subject, org));
      if (boundary === 'missing-org-key') await database.update(connectors).set({ status: 'revoked', revokedAt: new Date() })
        .where(eq(connectors.ownerDid, org));
      if (boundary === 'service-not-allowed') await database.update(identityMembers).set({ removedAt: null, allowedServices: ['infer'] })
        .where(eq(identityMembers.memberDid, agentDid()));
      const rows = await listDiscoveryDelegatedConnectors(context);
      expect(rows.every(row => !row.usable)).toBe(true);
      if (['revoked-grant', 'expired-grant'].includes(boundary)) expect(rows).toEqual([]);
      await expect(dispatchAgentRun(org, { prompt: 'Must not dispatch' }, {
        actorDid: agentDid(), actingFor: org,
      })).rejects.toMatchObject({ status: 403 });
      expect(h.fetch).not.toHaveBeenCalled();
      expect(credentialHash(await requireAgentKey(member))).toBe(personalHash);
    },
  );

  it.each(['scope-revoked', 'scope-excluded', 'custody-revoked', 'custody-expired'])(
    'own HTTP projection and the real TypeSafe gate agree on %s without discovery unsealing', async boundary => {
      const { requireGrantAndKey, vaultField } = await import('@/src/lib/typesafe/connector');
      const value = orgKey().secret;
      await sealAndStoreV2(vaultField(member), value);
      await database.insert(connectors).values({
        id: `typesafe-${sequence}`, ownerDid: member, provider: 'typesafe', channel: 'typesafe',
        connectorDid: 'did:imajin:typesafe-connector', slot: 'primary', sealedKeyField: vaultField(member),
        scopes: ['typesafe:decide'],
      });
      await database.insert(channelLinks).values({
        id: `typesafe-${sequence}`, channel: 'typesafe', channelUid: member, did: member,
        appDid: 'did:imajin:typesafe-connector', status: 'active', scopes: ['typesafe:decide'],
      });
      const context: InferenceAuthContext = {
        ownerDid: member, appDid, caller: { actorDid: member },
        toolAuth: { scopes: ['infer:completions', 'typesafe:decide'], serviceToken: false },
      };
      const read = async () => {
        const before = await permanentState();
        const blocked = () => { throw new Error('HTTP discovery must never access custody bytes'); };
        const get = vi.spyOn(vaultService, 'get').mockImplementation(blocked);
        const peek = vi.spyOn(vaultService, 'peek').mockImplementation(blocked);
        try {
          const rows = await listDiscoveryConnectorMetadata(context);
          expect(get).not.toHaveBeenCalled();
          expect(peek).not.toHaveBeenCalled();
          expect(await permanentState()).toBe(before);
          expect(JSON.stringify(rows)).not.toContain(value);
          expect(JSON.stringify(rows)).not.toContain(vaultField(member));
          return rows.find(row => row.provider === 'typesafe');
        } finally { get.mockRestore(); peek.mockRestore(); }
      };
      expect(await read()).toMatchObject({
        ownerDid: member, configured: true, usable: true, authority: 'own-key',
      });
      expect(await requireGrantAndKey(member, 'typesafe:decide')).toBe(value);
      if (boundary === 'scope-revoked') await database.update(connectors).set({ status: 'revoked' })
        .where(eq(connectors.ownerDid, member));
      if (boundary === 'scope-excluded') await database.update(connectors).set({ scopes: [] })
        .where(eq(connectors.ownerDid, member));
      if (boundary === 'custody-revoked') await database.update(vaultDelegationGrants).set({ status: 'revoked' })
        .where(eq(vaultDelegationGrants.field, vaultField(member)));
      if (boundary === 'custody-expired') await database.update(vaultDelegationGrants).set({ expiresAt: new Date(0) })
        .where(eq(vaultDelegationGrants.field, vaultField(member)));
      expect(await read()).toMatchObject({ usable: false, fix: { href: '/auth/connectors/typesafe' } });
      await expect(requireGrantAndKey(member, 'typesafe:decide')).rejects.toThrow();
    },
  );
  it('distinguishes a configured personal MCP connection from revoked custody and agrees with the real gate', async () => {
    await connect(false);
    const context = { ownerDid: member, caller: { actorDid: member } };
    expect(await discover(context)).toMatchObject({
      configured: true, usable: true, ownerDid: member, authority: 'own-key', grantStatus: 'granted',
    });
    const admitted = await authorizeExternalMcp({ memberDid: member, caller: context.caller });
    expect(admitted.ownerDid).toBe(member);
    admitted.credential = '';
    await database.update(vaultDelegationGrants).set({ status: 'revoked' })
      .where(eq(vaultDelegationGrants.subject, member));
    expect(await discover(context)).toMatchObject({
      configured: true, usable: false, reason: { code: 'credential_unavailable' },
      fix: { actingDid: member },
    });
    await expect(authorizeExternalMcp({ memberDid: member, caller: context.caller }))
      .rejects.toMatchObject({ status: 403 });
  });

  it.each(['agent', 'presence'])('uses the assigned human keys for a %s MCP caller without a member grant', async subtype => {
    await connect(false);
    await assignAgent(member, subtype);
    const caller = { actorDid: agentDid(), actingFor: member };
    expect(await discover({ ownerDid: member, caller })).toMatchObject({
      ownerDid: member, authority: 'delegated', configured: true, usable: true,
    });
    const admitted = await authorizeExternalMcp({ memberDid: agentDid(), caller });
    expect(admitted.ownerDid).toBe(member);
    admitted.credential = '';
    await database.update(identityMembers).set({ allowedServices: ['infer'] })
      .where(eq(identityMembers.memberDid, agentDid()));
    expect(await discover({ ownerDid: member, caller })).toMatchObject({
      usable: false, configurationStatus: 'not-disclosed', reason: { code: 'service_not_allowed' },
      fix: { href: '/auth/agents', actingDid: member },
    });
    await expect(authorizeExternalMcp({ memberDid: agentDid(), caller })).rejects.toMatchObject({
      status: 403, code: 'service_not_allowed',
    });
  });

  it.each(['valid', 'foreign-grantee', 'revoked', 'oneTime', 'wrong-field'])(
    'org HTTP discovery and invocation agree on real node self-custody: %s', async boundary => {
      await asOrg();
      const input = orgKey();
      expect((await orgRequest('POST', 'warp', input)).status).toBe(201);
      await assignAgent(org);
      const [row] = await orgRows();
      const sealed = await sealAndStoreV2(row.sealedKeyField!, input.secret);
      // Retire the prior owner-subject grant, leaving only the real self-grant active.
      const prior = await database.select().from(vaultDelegationGrants)
        .where(eq(vaultDelegationGrants.field, row.sealedKeyField!));
      for (const grant of prior.filter(grant => grant.id !== sealed.grantId)) {
        await database.update(vaultDelegationGrants).set({ status: 'superseded' })
          .where(eq(vaultDelegationGrants.id, grant.id));
      }
      const changes: Partial<typeof vaultDelegationGrants.$inferInsert> = {};
      if (boundary === 'foreign-grantee') changes.grantedTo = 'did:imajin:foreignnode';
      if (boundary === 'revoked') changes.status = 'revoked';
      if (boundary === 'oneTime') changes.oneTime = true;
      if (boundary === 'wrong-field') changes.field = 'external-mcp-key:other:did:imajin:otherorg';
      if (boundary !== 'valid') await database.update(vaultDelegationGrants).set(changes)
        .where(eq(vaultDelegationGrants.id, sealed.grantId!));
      const caller = { actorDid: agentDid(), actingAs: org };
      expect(await discover({ ownerDid: org, caller }, warp, 'http')).toMatchObject({ usable: boundary === 'valid' });
      if (boundary === 'valid') expect(await requireAgentKey(org, caller)).toBe(input.secret);
      else await expect(requireAgentKey(org, caller)).rejects.toMatchObject({ status: 403 });
    },
  );

  it.each(['agent', 'presence'])('uses the assigned org HTTP keys for a %s without a member grant', async subtype => {
    await asOrg();
    expect((await orgRequest('POST', 'warp', orgKey())).status).toBe(201);
    await assignAgent(org, subtype);
    const caller = { actorDid: agentDid(), actingAs: org };
    const context = { ownerDid: org, caller };
    expect(await discover(context, warp, 'http')).toMatchObject({
      ownerDid: org, authority: 'org-held', configured: true, usable: true,
    });
    // This is the actual HTTP/MCP Warp credential gate, not a duplicate test predicate.
    expect(await requireAgentKey(org, caller)).toBe(h.secrets[0]);
    await database.update(identityMembers).set({ removedAt: new Date() })
      .where(eq(identityMembers.memberDid, agentDid()));
    expect(await discover(context, warp, 'http')).toMatchObject({
      usable: false, configurationStatus: 'not-disclosed', reason: { code: 'agent_not_assigned' },
    });
    await expect(requireAgentKey(org, caller)).rejects.toMatchObject({ status: 403, code: 'agent_not_assigned' });
  });

  it.each(['revoked-grant', 'removed-member', 'presence-member', 'suspended-org', 'expired-custody'])(
    'member-grant HTTP discovery and the actual Warp gate both refuse %s', async boundary => {
      await asOrg();
      expect((await orgRequest('POST', 'warp', orgKey())).status).toBe(201);
      await database.insert(orgConnectionMemberGrants).values({
        id: `discovery-grant-${sequence}`, orgDid: org, memberDid: member, provider: 'warp',
        connectionId: (await orgRows())[0].id, grantedByDid: member,
      });
      const caller = { actorDid: member, actingAs: org };
      const context = { ownerDid: org, caller };
      expect(await discover(context, warp, 'http')).toMatchObject({
        configured: true, usable: true, ownerDid: org, authority: 'member-grant',
      });
      expect(await requireAgentKey(org, caller)).toBe(h.secrets[0]);
      if (boundary === 'revoked-grant') await database.update(orgConnectionMemberGrants).set({ revokedAt: new Date() })
        .where(eq(orgConnectionMemberGrants.memberDid, member));
      if (boundary === 'removed-member') await database.update(identityMembers).set({ removedAt: new Date() })
        .where(eq(identityMembers.memberDid, member));
      if (boundary === 'presence-member') await database.update(identities).set({ subtype: 'presence' })
        .where(eq(identities.id, member));
      if (boundary === 'suspended-org') await database.update(identities).set({ suspendedAt: new Date() })
        .where(eq(identities.id, org));
      if (boundary === 'expired-custody') await database.update(vaultDelegationGrants).set({ expiresAt: new Date(0) })
        .where(eq(vaultDelegationGrants.subject, org));
      const row = await discover(context, warp, 'http');
      expect(row.usable).toBe(false);
      expect(row.fix).toMatchObject({ actingDid: org, href: expect.stringMatching(/^\/auth\//) });
      await expect(requireAgentKey(org, caller)).rejects.toMatchObject({ status: 403 });
    },
  );

  it.each(['missing-token-scope', 'missing-consent-scope', 'revoked-consent', 'missing-service-approval'])(
    'a configured app MCP connection remains unusable for %s', async boundary => {
      await connect(false);
      await installApp();
      const context: InferenceAuthContext = {
        ownerDid: member, caller: { actorDid: member }, appDid,
        toolAuth: { scopes: [EXTERNAL_MCP_SCOPE], serviceToken: true },
      };
      expect((await discover(context)).usable).toBe(true);
      if (boundary === 'missing-token-scope') context.toolAuth!.scopes = ['infer:completions'];
      if (boundary === 'missing-consent-scope') await database.update(channelLinks).set({ scopes: ['infer:completions'] })
        .where(eq(channelLinks.did, member));
      if (boundary === 'revoked-consent') await database.update(channelLinks).set({ revokedAt: new Date() })
        .where(eq(channelLinks.did, member));
      if (boundary === 'missing-service-approval') await database.update(registryApps).set({ approvedServiceScopes: ['infer:completions'] })
        .where(eq(registryApps.appDid, appDid));
      const row = await discover(context);
      expect(row).toMatchObject({ usable: false, configurationStatus: 'not-disclosed' });
      // Token-scope denial belongs to requireAppAuth; the other boundaries are the shared call gate.
      if (boundary !== 'missing-token-scope') await expect(authorizeExternalMcp({
        memberDid: member, caller: context.caller, appDid, serviceToken: true,
      })).rejects.toMatchObject({ status: 403 });
    },
  );
});

const upstreamOrigin = 'https://external-api.example';
const serviceHeaders = { authorization: 'Bearer FAKE_APP_TOKEN' };
function declaration(origin = upstreamOrigin) {
  return { id: 'catalog', origin, credentialHeader: 'X-API-Key', credentialPrefix: '', requireIntent: false,
    paths: [{ path: '/items', methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] }] };
}
function upstreamCall(extra: Record<string, unknown> = {}) {
  return { memberDid: member, upstreamId: 'catalog', path: '/items', method: 'GET', ...extra };
}
function selector() { return { appDid, upstreamId: 'catalog' }; }
async function installUpstream(write = false, tagged = true, grant = true, target = declaration()) {
  await installApp(true, grant);
  const scopes = [UPSTREAM_READ_SCOPE, ...(write ? [UPSTREAM_WRITE_SCOPE] : [])];
  await database.update(registryApps).set({ approvedServiceScopes: scopes }).where(eq(registryApps.appDid, appDid));
  await database.update(channelLinks).set({ scopes }).where(eq(channelLinks.did, member));
  h.app!.scopes = scopes;
  expect((await call(DECLARE, 'PUT', { upstreams: [target] }, serviceHeaders)).status).toBe(200);
  const connected = await call(CONNECT_UPSTREAM, 'POST', {
    ...selector(), origin: upstreamOrigin, secret: fakeSecret(), ...(tagged ? { orgContextDid: org } : {}),
  });
  expect(connected.status).toBe(201);
  return connected;
}
async function readUpstreamStatus() {
  const query = new URLSearchParams(selector()).toString();
  const response = await CONNECTION_STATUS(new NextRequest(`https://kernel.test/connections/api/upstreams/connection?${query}`));
  expect(response.status).toBe(200);
  const result = await response.json();
  h.outputs.push(result);
  return result;
}
async function expectUpstreamRefused(status: number, input: unknown = upstreamCall()) {
  const before = await permanentState();
  const upstreamCalls = h.upstream.mock.calls.length;
  const result = await call(UPSTREAM, 'POST', input, serviceHeaders);
  expect(result.status).toBe(status);
  expect(h.upstream).toHaveBeenCalledTimes(upstreamCalls);
  expect(await permanentState()).toBe(before);
  return result;
}
describe('upstream signed intents: route, real SQL and Ed25519', () => {
  const agentKeys = generateKeypair();
  const agentDid = () => `${member}agent`;
  async function setup(tagged = true, queryParameters?: string[]) {
    await installUpstream(true, tagged, true, { ...declaration(), requireIntent: true, ...(
      queryParameters ? { queryParameters } : {}
    ) });
    await database.insert(identities).values({
      id: agentDid(), publicKey: agentKeys.publicKey, scope: 'actor', subtype: 'agent',
    });
    await database.insert(identityMembers).values({
      identityDid: member, memberDid: agentDid(), role: 'agent',
    });
  }
  function signed(extra: Record<string, unknown> = {}, fields: Record<string, unknown> = {}, asMember = false) {
    const input = upstreamCall(extra);
    const payload = {
      domain: 'app-upstream-call-v1', signerDid: asMember ? member : agentDid(),
      memberDid: member, appDid, upstreamId: input.upstreamId, method: input.method, path: input.path,
      bodyHash: credentialHash(typeof input.body === 'string' ? input.body : ''),
      ...('query' in input ? { query: input.query } : {}),
      ...('headers' in input ? { headers: input.headers } : {}),
      expiresAt: Date.now() + 60_000, nonce: randomUUID(), ...fields,
    };
    return { ...input, intent: {
      ...payload, signature: crypto.signSync(canonicalize(payload), asMember ? keys.privateKey : agentKeys.privateKey),
    } };
  }
  async function refused(input: unknown, status = 403) {
    const read = vi.spyOn(vaultService, 'get');
    try {
      const result = await expectUpstreamRefused(status, input);
      expect(read).not.toHaveBeenCalled();
      return result;
    } finally { read.mockRestore(); }
  }
  it.each([true, false])('accepts a serving agent with personal custody, org-tagged=%s, despite act-as headers', async tagged => {
    await setup(tagged);
    const input = signed({ method: 'POST', body: '{"message":"é"}', reason: 'member-request' });
    expect((await call(UPSTREAM, 'POST', input, { ...serviceHeaders, 'x-acting-as': org })).status).toBe(200);
    const records = (await database.select().from(attestations).where(eq(attestations.subjectDid, member)))
      .filter(row => ['call', 'call-admitted'].includes((row.payload as { action: string }).action));
    expect(records).toHaveLength(2);
    for (const row of records) {
      expect(row.payload).toMatchObject({
        signerDid: agentDid(), memberDid: member, appDid, orgContextDid: tagged ? org : null,
      });
      expect(crypto.verifySync(row.signature, canonicalize({
        subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
        context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
      }), keys.publicKey)).toBe(true);
      expect(JSON.stringify(row.payload)).not.toMatch(/message|signature|bodyHash|nonce|\/items/);
    }
    expect(h.upstream).toHaveBeenCalledTimes(1);
  });
  it('accepts the member signature without requiring any agent relationship', async () => {
    await setup();
    await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, agentDid()));
    expect((await call(UPSTREAM, 'POST', signed({}, {}, true), serviceHeaders)).status).toBe(200);
  });
  it('binds a template call intent to the concrete numeric path, never to the template', async () => {
    await setup();
    const target = {
      ...declaration(), requireIntent: true,
      paths: [{ path: '/campaigns/{id}', methods: ['GET'],
        pathParameters: { id: { type: 'positive-integer', maxDigits: 20 } } }],
    };
    expect((await call(DECLARE, 'PUT', { upstreams: [target] }, serviceHeaders)).status).toBe(200);
    expect((await call(CONNECT_UPSTREAM, 'POST', {
      ...selector(), origin: upstreamOrigin, secret: fakeSecret(),
    })).status).toBe(201);
    const input = signed({ path: '/campaigns/42' });
    await refused({ ...input, path: '/campaigns/43' });
    expect((await call(UPSTREAM, 'POST', input, serviceHeaders)).status).toBe(200);
    expect(h.upstream.mock.lastCall?.[0]).toBe(`${upstreamOrigin}/campaigns/42`);
    await refused(input);
    await refused(signed({ path: '/campaigns/0' }));
  });
  it.each([true, false])('combines signed intent, canonical query and If-Match with member signer=%s', async asMember => {
    await setup(true, ['account', 'cursor']);
    const input = signed({
      method: 'PATCH', body: '{"name":"fixture"}', reason: 'member-request',
      query: { cursor: 'page+2/=', account: 'fixture' }, headers: { 'If-Match': '"v1"' },
    }, {}, asMember);
    h.upstream.mockResolvedValue(new Response('{}', { headers: { ETag: '"v2"' } }));
    const response = await call(UPSTREAM, 'POST', {
      ...input, query: { account: 'fixture', cursor: 'page+2/=' },
    }, serviceHeaders);
    expect(response).toMatchObject({ status: 200, body: { status: 200, headers: { ETag: '"v2"' } } });
    expect(h.upstream).toHaveBeenCalledWith(`${upstreamOrigin}/items?account=fixture&cursor=page%2B2%2F%3D`, {
      method: 'PATCH', body: input.body, headers: {
        'Content-Type': 'application/json', 'X-API-Key': h.secrets[0], 'If-Match': '"v1"',
      },
    }, { connector: 'app-upstream', timeoutMs: 30_000, allowPrivate: false });
    const records = await database.select().from(attestations).where(eq(attestations.subjectDid, member));
    expect(records.filter(row => (row.payload as { action: string }).action === 'call-admitted')).toHaveLength(1);
  });
  it.each([
    { query: { account: 'other', cursor: 'page+2/=' } },
    { query: { account: 'fixture' } },
    { query: undefined },
    { headers: { 'If-Match': '*' } },
    { headers: undefined },
  ])('refuses query or conditional-header tampering before vault access %#', async extra => {
    await setup(true, ['account', 'cursor']);
    const input = signed({
      method: 'PATCH', body: '{}', reason: 'member-request',
      query: { account: 'fixture', cursor: 'page+2/=' }, headers: { 'If-Match': '"v1"' },
    });
    await refused({ ...input, ...extra });
    // Refusal does not consume the original intent or its nonce.
    expect((await call(UPSTREAM, 'POST', input, serviceHeaders)).status).toBe(200);
  });
  it.each([
    { query: { account: 'fixture' } },
    { headers: { 'If-Match': '"v1"' } },
  ])('refuses adding unsigned selectors or headers to an otherwise valid intent %#', async extra => {
    await setup(true, ['account']);
    await refused({ ...signed(), ...extra });
  });
  it.each(['query', 'headers'])('checks %s binding even with a valid signature on different values', async field => {
    await setup(true, ['account']);
    const input = signed({ query: { account: 'fixture' }, headers: { 'If-Match': '"v1"' } }, {
      [field]: field === 'query' ? { account: 'other' } : { 'If-Match': '*' },
    });
    await refused(input);
  });
  it.each([
    { query: { account: 'other' } }, { headers: { 'If-Match': '*' } },
  ])('refuses rewriting both the call and signed fields without a new signature %#', async extra => {
    await setup(true, ['account']);
    const input = signed({ query: { account: 'fixture' }, headers: { 'If-Match': '"v1"' } });
    await refused({ ...input, ...extra, intent: { ...input.intent, ...extra } });
  });
  it('keeps old no-query signatures compatible with empty query and header maps', async () => {
    await setup();
    const input = signed();
    expect((await call(UPSTREAM, 'POST', { ...input, query: {}, headers: {} }, serviceHeaders)).status).toBe(200);
  });
  it.each(['unrelated', 'removed', 'wrong-role', 'human', 'wrong-scope', 'suspended', 'unknown'])(
    'refuses signer boundary %s with no unseal, upstream or persisted changes', async boundary => {
      await setup();
      if (boundary === 'unrelated') await database.update(identityMembers).set({ identityDid: org }).where(eq(identityMembers.memberDid, agentDid()));
      if (boundary === 'removed') await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, agentDid()));
      if (boundary === 'wrong-role') await database.update(identityMembers).set({ role: 'member' }).where(eq(identityMembers.memberDid, agentDid()));
      if (boundary === 'human') await database.update(identities).set({ subtype: 'human' }).where(eq(identities.id, agentDid()));
      if (boundary === 'wrong-scope') await database.update(identities).set({ scope: 'business' }).where(eq(identities.id, agentDid()));
      if (boundary === 'suspended') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, agentDid()));
      await refused(signed({}, boundary === 'unknown' ? { signerDid: 'did:imajin:unknown' } : {}));
    });
  it.each([
    { method: 'HEAD' }, { path: '/other' }, { body: '{"changed":true}' },
    { memberDid: 'did:imajin:other' }, { upstreamId: 'other' },
  ])('refuses relay tampering %#', async extra => {
    await setup();
    const input = signed();
    // POST permits a body so the body-tamper case reaches the intent verifier.
    const original = 'body' in extra ? signed({ method: 'POST', reason: 'member-request', body: '{}' }) : input;
    await refused({ ...original, ...extra });
  });
  it.each([
    { appDid: 'did:imajin:other' }, { memberDid: 'did:imajin:other' },
    { upstreamId: 'other' }, { method: 'HEAD' }, { path: '/other' },
    { bodyHash: 'a'.repeat(64) }, { expiresAt: 1 },
    { expiresAt: Number.MAX_SAFE_INTEGER },
  ])('refuses signed mismatches or invalid freshness %#', async fields => {
    await setup();
    await refused(signed({}, fields));
  });
  it('refuses invalid signature and does not burn a nonce on refusal', async () => {
    await setup();
    const input = signed();
    await refused({ ...input, intent: { ...input.intent, signature: crypto.signSync('wrong payload', keys.privateKey) } });
    expect((await call(UPSTREAM, 'POST', input, serviceHeaders)).status).toBe(200);
  });
  it('rechecks the agent relationship on each new intent', async () => {
    await setup();
    expect((await call(UPSTREAM, 'POST', signed(), serviceHeaders)).status).toBe(200);
    await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, agentDid()));
    await refused(signed());
  });
  it('refuses a used nonce even on a newly signed different call', async () => {
    await setup();
    const input = signed();
    expect((await call(UPSTREAM, 'POST', input, serviceHeaders)).status).toBe(200);
    await refused(input);
    await refused(signed({ method: 'HEAD' }, { nonce: input.intent.nonce }));
  });
  it('arbitrates concurrent identical intents with one upstream and one admission', async () => {
    await setup();
    const input = signed();
    const results = await Promise.all([
      call(UPSTREAM, 'POST', input, serviceHeaders), call(UPSTREAM, 'POST', input, serviceHeaders),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 403]);
    expect(h.upstream).toHaveBeenCalledTimes(1);
    const records = await database.select().from(attestations).where(eq(attestations.subjectDid, member));
    expect(records.filter(row => (row.payload as { action: string }).action === 'call-admitted')).toHaveLength(1);
  });
  it('consumes admission on transport failure and never retries a captured intent', async () => {
    await setup();
    const input = signed();
    h.upstream.mockRejectedValueOnce(new Error('Synthetic upstream failure'));
    expect((await call(UPSTREAM, 'POST', input, serviceHeaders)).status).toBe(502);
    await refused(input);
  });
  it.each(['consent', 'reason', 'path', 'custody'])('writes no admission on existing %s refusal', async boundary => {
    await setup();
    if (boundary === 'consent') await database.update(channelLinks).set({ revokedAt: new Date() }).where(eq(channelLinks.did, member));
    if (boundary === 'custody') await database.update(vaultDelegationGrants).set({ status: 'revoked' }).where(eq(vaultDelegationGrants.subject, member));
    const input = boundary === 'reason' ? signed({ method: 'POST' })
      : boundary === 'path' ? signed({ path: '/not-declared' }) : signed();
    await expectUpstreamRefused(boundary === 'reason' ? 400 : 403, input);
  });
  it('does not call upstream or persist if admission cannot be signed', async () => {
    await setup();
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    await expectUpstreamRefused(503, signed());
  });
  it('defaults new declarations to required, permits explicit rollout and keeps legacy stored callers', async () => {
    await installUpstream();
    const { requireIntent: _flag, ...legacy } = declaration();
    // Pre-rollout storage, not a fresh declaration.
    await database.update(registryApps).set({ upstreams: [legacy] }).where(eq(registryApps.appDid, appDid));
    expect((await resolveAppUpstream(appDid, 'catalog')).requireIntent).toBe(false);
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    const updated = await call(DECLARE, 'PUT', { upstreams: [legacy] }, serviceHeaders);
    expect(updated.body.upstreams[0].requireIntent).toBe(true);
    await refused(upstreamCall());
    // Requirement-only updates do not rotate the connection binding or key.
    expect((await call(UPSTREAM, 'POST', signed({}, {}, true), serviceHeaders)).status).toBe(200);
    const before = await permanentState();
    expect((await call(DECLARE, 'PUT', { upstreams: [declaration()] }, serviceHeaders)).status).toBe(409);
    expect(await permanentState()).toBe(before);
    expect((await call(DECLARE, 'PUT', { upstreams: [] }, serviceHeaders)).status).toBe(200);
    const withdrawn = await permanentState();
    expect((await call(DECLARE, 'PUT', { upstreams: [declaration()] }, serviceHeaders)).status).toBe(409);
    expect(await permanentState()).toBe(withdrawn);
    await refused(upstreamCall());
  });
  it('keeps explicit rollout opt-out but never ignores an invalid supplied intent', async () => {
    await installUpstream();
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    await refused(signed({}, { appDid: org }, true));
  });
  it('does not let withdrawing and re-adding an upstream bypass enabled intent checks', async () => {
    await setup();
    expect((await call(DECLARE, 'PUT', { upstreams: [] }, serviceHeaders)).status).toBe(200);
    const before = await permanentState();
    expect((await call(DECLARE, 'PUT', { upstreams: [declaration()] }, serviceHeaders)).status).toBe(409);
    expect(await permanentState()).toBe(before);
    expect((await call(DECLARE, 'PUT', { upstreams: [{ ...declaration(), requireIntent: true }] }, serviceHeaders)).status).toBe(200);
    await refused(upstreamCall());
    expect((await call(UPSTREAM, 'POST', signed(), serviceHeaders)).status).toBe(200);
  });
  it('also protects a required stored declaration without historical declaration evidence', async () => {
    await installUpstream();
    await database.update(registryApps).set({
      upstreams: [{ ...declaration(), requireIntent: true }],
    }).where(eq(registryApps.appDid, appDid));
    const before = await permanentState();
    expect((await call(DECLARE, 'PUT', { upstreams: [declaration()] }, serviceHeaders)).status).toBe(409);
    expect(await permanentState()).toBe(before);
    expect((await call(DECLARE, 'PUT', { upstreams: [] }, serviceHeaders)).status).toBe(200);
    const withdrawn = await permanentState();
    expect((await call(DECLARE, 'PUT', { upstreams: [declaration()] }, serviceHeaders)).status).toBe(409);
    expect(await permanentState()).toBe(withdrawn);
  });
  it('checks every opted-out upstream without blocking a different required peer', async () => {
    await setup();
    const other = { ...declaration(), id: 'other' };
    expect((await call(DECLARE, 'PUT', {
      upstreams: [{ ...declaration(), requireIntent: true }, other],
    }, serviceHeaders)).status).toBe(200);
    const before = await permanentState();
    expect((await call(DECLARE, 'PUT', { upstreams: [other, declaration()] }, serviceHeaders)).status).toBe(409);
    expect(await permanentState()).toBe(before);
  });
});

describe('registered app service → declared external API', () => {
  // Bedrock-shaped contract: 41 non-spend operations, 18 separately consented queries.
  const resources = ['advertisers', 'campaigns', 'adgroups', 'ads', 'creatives', 'audiences', 'pixels', 'reports'];
  const boundedPaths = resources.flatMap(resource => [
    { path: `/v1/${resource}`, methods: ['GET', 'POST'] },
    { path: `/v1/${resource}/{id}`, methods: ['GET', 'PUT', 'DELETE'],
      pathParameters: { id: { type: 'positive-integer', maxDigits: 20 } } },
  ]);
  const bedrock = () => ({
    ...declaration(),
    paths: [...boundedPaths, { path: '/v1/status', methods: ['GET'] }],
    queryParameters: [
      'page', 'limit', 'offset', 'cursor', 'sort', 'order', 'status', 'name', 'search',
      'advertiser_id', 'campaign_id', 'adgroup_id', 'start_date', 'end_date', 'fields',
      'metrics', 'dimensions', 'timezone',
    ],
  });
  it('PUT/GET returns exactly 41 operations and separate query consent without dropping bound consent', async () => {
    const target = bedrock();
    const connected = await installUpstream(true, true, true, target);
    const response = await DECLARATION(new NextRequest(
      `https://kernel.test/connections/api/upstreams?${new URLSearchParams(selector())}`,
    ));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const review = await response.json();
    expect(review.paths).toEqual(target.paths);
    expect(review.permissions).toHaveLength(41);
    expect(review.operationPermissionCount).toBe(41);
    expect(review.permissions.every((permission: string) => !permission.startsWith('QUERY '))).toBe(true);
    expect(review.queryPermissions).toEqual(target.queryParameters.map(name => `QUERY ${name}`).sort());
    expect(review.queryPermissions).toHaveLength(18);
    expect(review.consentPermissions).toEqual(connected.body.permissions);
    expect(review.binding).toBe(upstreamBinding(appDid, await resolveAppUpstream(appDid, 'catalog')));
    expect(connected.body.permissions).toEqual(expect.arrayContaining([
      ...review.permissions, ...review.queryPermissions,
      'PARAM GET /v1/campaigns/{id} {id} positive-integer maxDigits=20',
    ]));
    expect(connected.body.consentedPermissions).toEqual(connected.body.permissions);
    const history = await database.select().from(attestations).where(eq(attestations.subjectDid, member));
    expect(history.find(row => (row.payload as { action: string }).action === 'connected')?.payload)
      .toMatchObject({ permissions: connected.body.permissions });
  });
  it.each([false, true])('enforces numeric template boundaries before vault access with acting-as-org header=%s', async actingAsOrg => {
    await installUpstream(true, true, true, bedrock());
    const headers = actingAsOrg ? { ...serviceHeaders, 'x-acting-as': org } : serviceHeaders;
    expect((await call(UPSTREAM, 'POST', upstreamCall({ path: '/v1/campaigns/42', query: { page: '1' } }), headers)).status).toBe(200);
    const readKey = vi.spyOn(vaultService, 'get');
    try {
      for (const path of ['/v1/undeclared/42', '/v1/campaigns/abc', '/v1/campaigns/0', '/v1/campaigns/42/extra']) {
        await expectUpstreamRefused(403, upstreamCall({ path }));
      }
      for (const resource of resources.slice(0, 4)) {
        await expectUpstreamRefused(403, upstreamCall({
          path: `/v1/${resource}/42`, method: 'PATCH', reason: 'member-request', body: '{}',
        }));
      }
      await expectUpstreamRefused(403, upstreamCall({ path: '/v1/campaigns/42', query: { undeclared: '1' } }));
      expect(readKey).not.toHaveBeenCalled();
    } finally { readKey.mockRestore(); }
  });
  it('invalidates bound-only changes before unseal and retains old signed consent until reconnect', async () => {
    const target = bedrock();
    const connected = await installUpstream(true, true, true, target);
    const previousBinding = upstreamBinding(appDid, await resolveAppUpstream(appDid, 'catalog'));
    const paths = target.paths.map(entry => entry.path === '/v1/campaigns/{id}'
      ? { ...entry, pathParameters: { id: { type: 'positive-integer', maxDigits: 5 } } } : entry);
    expect((await call(DECLARE, 'PUT', { upstreams: [{ ...target, paths }] }, serviceHeaders)).status).toBe(200);
    expect(await readUpstreamStatus()).toMatchObject({
      connected: false, reconnectNeeded: true, consentedPermissions: connected.body.permissions,
    });
    const readKey = vi.spyOn(vaultService, 'get');
    try {
      await expectUpstreamRefused(403, upstreamCall({ path: '/v1/campaigns/42' }));
      expect(readKey).not.toHaveBeenCalled();
    } finally { readKey.mockRestore(); }
    const before = await permanentState();
    expect((await call(CONNECT_UPSTREAM, 'POST', {
      ...selector(), origin: upstreamOrigin, binding: previousBinding, secret: fakeSecret(),
    })).status).toBe(409);
    expect(await permanentState()).toBe(before);
    expect((await call(CONNECT_UPSTREAM, 'POST', {
      ...selector(), origin: upstreamOrigin, secret: fakeSecret(),
    })).status).toBe(201);
    expect((await readUpstreamStatus()).connected).toBe(true);
    expect((await call(UPSTREAM, 'POST', upstreamCall({ path: '/v1/campaigns/42' }), serviceHeaders)).status).toBe(200);
    await expectUpstreamRefused(403, upstreamCall({ path: '/v1/campaigns/123456' }));
    const histories = await database.select().from(attestations).where(eq(attestations.subjectDid, appDid));
    const updated = histories.find(row => {
      const payload = row.payload as { upstreams?: { paths?: typeof paths }[] };
      return payload.upstreams?.[0]?.paths?.some(entry => entry.pathParameters?.id.maxDigits === 5);
    });
    expect(updated?.payload).toMatchObject({ previous: [target], upstreams: [{ ...target, paths }] });
    expect(crypto.verifySync(updated!.signature, canonicalize({
      subject_did: updated!.subjectDid, type: updated!.type, context_id: updated!.contextId,
      context_type: updated!.contextType, payload: updated!.payload, issued_at: updated!.issuedAt.getTime(),
    }), keys.publicKey)).toBe(true);
  });
  it.each([false, true])('calls each of 18 declared query names with an acting-as-org header=%s', async actingAsOrg => {
    const queryParameters = Array.from({ length: 18 }, (_, i) => `param${i}`);
    await installUpstream(false, true, true, { ...declaration(), queryParameters });
    const headers = actingAsOrg ? { ...serviceHeaders, 'x-acting-as': org } : serviceHeaders;
    for (const name of queryParameters) {
      const result = await call(UPSTREAM, 'POST', upstreamCall({ query: { [name]: '1' } }), headers);
      expect(result).toMatchObject({ status: 200, body: { status: 200 } });
      expect(h.upstream.mock.lastCall?.[0]).toBe(`${upstreamOrigin}/items?${name}=1`);
    }
    const before = await permanentState();
    const denied = await call(UPSTREAM, 'POST', upstreamCall({ query: { undeclared: '1' } }), headers);
    expect(denied).toMatchObject({ status: 403, body: { error: 'Undeclared upstream query parameter' } });
    expect(h.upstream).toHaveBeenCalledTimes(18);
    expect(await permanentState()).toBe(before);
  });
  it('roundtrips mock Bedrock pagination, If-Match concurrency and 429 retry metadata without credential disclosure', async () => {
    const target = { ...declaration(), queryParameters: ['account', 'cursor'] };
    await installUpstream(true, true, true, target);
    h.upstream.mockImplementation(async (destination, options) => {
      expect(h.openTransactions).toBe(0);
      const url = new URL(destination);
      expect(url.origin).toBe(upstreamOrigin);
      expect(url.pathname).toBe('/items');
      expect(options.headers['X-API-Key']).toBe(h.secrets[0]);
      if (options.method === 'PATCH') {
        return new Response('', { status: options.headers['If-Match'] === '"v1"' ? 200 : 412,
          headers: { ETag: '"v2"', 'set-cookie': 'private=provider' } });
      }
      if (url.searchParams.get('cursor') === 'throttled') {
        return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': '3' } });
      }
      return Response.json({ items: [url.searchParams.get('cursor') ? 2 : 1], nextCursor: 'page+2/=' },
        { headers: { ETag: '"v1"', 'x-debug': h.secrets[0] } });
    });
    const first = await call(UPSTREAM, 'POST', upstreamCall({ query: { account: 'fixture' } }), serviceHeaders);
    expect(first.body.headers).toEqual({ ETag: '"v1"' });
    const cursor = JSON.parse(first.body.body).nextCursor;
    const second = await call(UPSTREAM, 'POST', upstreamCall({ query: { cursor, account: 'fixture' } }), serviceHeaders);
    expect(JSON.parse(second.body.body).items).toEqual([2]);
    expect(h.upstream.mock.calls[1][0]).toBe(`${upstreamOrigin}/items?account=fixture&cursor=page%2B2%2F%3D`);
    for (const [etag, status] of [['"stale"', 412], ['"v1"', 200]] as const) {
      const changed = await call(UPSTREAM, 'POST', upstreamCall({
        method: 'PATCH', reason: 'member-request', body: '{"name":"fixture"}', headers: { 'If-Match': etag },
      }), serviceHeaders);
      expect(changed.body).toMatchObject({ status, headers: { ETag: '"v2"' } });
      expect(changed.headers.get('etag')).toBeNull();
      expect(changed.headers.get('set-cookie')).toBeNull();
    }
    const limited = await call(UPSTREAM, 'POST', upstreamCall({ query: { cursor: 'throttled' } }), serviceHeaders);
    expect(limited).toMatchObject({ status: 200, body: { status: 429, headers: { 'Retry-After': '3' } } });
    expect(limited.headers.get('retry-after')).toBeNull();
    const logs = await database.select().from(attestations).where(eq(attestations.subjectDid, member));
    const audits = logs.filter(row => (row.payload as { action: string }).action === 'call');
    expect(audits).toHaveLength(5);
    for (const audit of audits) {
      expect(audit.payload).not.toHaveProperty('query');
      expect(audit.payload).not.toHaveProperty('headers');
    }
  });
  it('requires reconnecting for query allowlist changes but not reordering', async () => {
    const target = { ...declaration(), queryParameters: ['account', 'cursor'] };
    const connected = await installUpstream(false, true, true, target);
    expect(connected.body.permissions).toContain('QUERY cursor');
    for (const queryParameters of [['cursor', 'account'], ['account'], ['account', 'cursor', 'page'], []]) {
      expect((await call(DECLARE, 'PUT', { upstreams: [{ ...target, queryParameters }] }, serviceHeaders)).status).toBe(200);
      if (queryParameters.length === 2) {
        expect((await readUpstreamStatus()).connected).toBe(true);
      } else {
        expect((await readUpstreamStatus()).connected).toBe(false);
        const readKey = vi.spyOn(vaultService, 'get');
        try {
          await expectUpstreamRefused(403);
          expect(readKey).not.toHaveBeenCalled();
        } finally { readKey.mockRestore(); }
      }
    }
  });
  it.each([
    [403, { query: { undeclared: '1' } }],
    [400, { query: { api_key: 'value' } }],
    [400, { query: { cursor: 'https://evil.test' } }],
    [400, { query: { cursor: '1&url=evil' } }],
    [400, { headers: { Authorization: 'not-forwarded' } }],
    [400, { headers: { 'If-Match': 'v1\r\nHost: evil.test' } }],
    [400, { method: 'POST', reason: 'member-request', body: '--multipart-boundary' }],
  ])('rejects invalid query/header/multipart input before egress and permanent writes %#', async (status, extra) => {
    const target = { ...declaration(), queryParameters: ['cursor'] };
    await installUpstream(true, true, true, target);
    await expectUpstreamRefused(status as number, upstreamCall(extra as Record<string, unknown>));
  });
  it.each(['query', 'request-header', 'response-header'])('refuses %s credential injection/echo and records only generic upstream failure', async channel => {
    const target = { ...declaration(), queryParameters: ['cursor'] };
    await installUpstream(false, true, true, target);
    const extra = channel === 'query' ? { query: { cursor: h.secrets[0] } }
      : channel === 'request-header' ? { headers: { 'If-Match': h.secrets[0] } } : {};
    h.upstream.mockResolvedValue(new Response('safe', { headers: { ETag: h.secrets[0] } }));
    expect((await call(UPSTREAM, 'POST', upstreamCall(extra), serviceHeaders)).status).toBe(502);
    expect(h.upstream).toHaveBeenCalledTimes(channel === 'response-header' ? 1 : 0);
    const logs = await database.select().from(attestations).where(eq(attestations.subjectDid, member));
    expect(logs.at(-1)?.payload).toMatchObject({ outcome: 'upstream-failed' });
  });
  it('rate-limits before any database read or transaction and writes no refusal audit', async () => {
    await installUpstream();
    for (let i = 0; i < EXTERNAL_MCP_MEMBER_LIMIT; i++) {
      expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    }
    const reads = h.selectReads;
    const transactions = h.transactionsStarted;
    await expectUpstreamRefused(429);
    expect(h.selectReads).toBe(reads);
    expect(h.transactionsStarted).toBe(transactions);
  });
  it('caps in-flight app calls before DB access, releases capacity, and holds no transaction across I/O', async () => {
    await installUpstream();
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    h.upstream.mockImplementation(async () => {
      expect(h.openTransactions).toBe(0);
      await gate;
      return Response.json({ items: [] });
    });
    const pending = Array.from({ length: EXTERNAL_MCP_IN_FLIGHT_LIMIT }, () => call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders));
    try {
      await vi.waitFor(() => expect(h.upstream).toHaveBeenCalledTimes(EXTERNAL_MCP_IN_FLIGHT_LIMIT));
      const reads = h.selectReads;
      const transactions = h.transactionsStarted;
      await expectUpstreamRefused(503);
      expect(h.selectReads).toBe(reads);
      expect(h.transactionsStarted).toBe(transactions);
    } finally { unblock(); }
    expect((await Promise.all(pending)).every(result => result.status === 200)).toBe(true);
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
  });
  it('uses binding rather than vendor for upstream authority and refuses ambiguous binding rows', async () => {
    await installUpstream();
    const [original] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    await database.update(connectors).set({ provider: 'display-only.example.test' })
      .where(eq(connectors.id, original.id));
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    await database.insert(connectors).values({
      ...original, id: `ambiguous_binding_${sequence}`, provider: 'another-label.example.test',
    });
    const readKey = vi.spyOn(vaultService, 'get');
    try {
      await expectUpstreamRefused(403);
      expect(readKey).not.toHaveBeenCalled();
    } finally { readKey.mockRestore(); }
    expect(h.upstream).toHaveBeenCalledTimes(1);
  });
  it('does not let an operator-approved app create audit records for a member who never consented', async () => {
    await installUpstream(false, true, false);
    await expectUpstreamRefused(403);
  });
  it('isolates two apps on the same host by binding and permits only the owner to revoke after declarations disappear', async () => {
    await installUpstream();
    const otherApp = `${appDid}second`;
    await database.insert(registryApps).values({
      id: `second_app_${sequence}`, appDid: otherApp, name: 'Second same-host service',
      ownerDid: org, publicKey: keys.publicKey, callbackUrl: 'https://artifact.test/callback',
      approvedServiceScopes: [UPSTREAM_READ_SCOPE],
    });
    await database.insert(channelLinks).values({
      id: `second_grant_${sequence}`, channel: 'app', channelUid: member, did: member,
      appDid: otherApp, status: 'active', scopes: [UPSTREAM_READ_SCOPE],
    });
    h.app!.appDid = otherApp;
    expect((await call(DECLARE, 'PUT', { upstreams: [declaration()] }, serviceHeaders)).status).toBe(200);
    expect((await call(CONNECT_UPSTREAM, 'POST', {
      ...selector(), appDid: otherApp, origin: upstreamOrigin, secret: fakeSecret(), orgContextDid: org,
    })).status).toBe(201);
    const held = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    expect(held).toHaveLength(2);
    expect(new Set(held.map(row => row.provider)).size).toBe(1);
    expect(new Set(held.map(row => row.slot)).size).toBe(2);
    expect(held.every(row => row.slot === row.upstreamBinding && row.purpose === 'inference')).toBe(true);
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    expect((await call(DECLARE, 'PUT', { upstreams: [] }, serviceHeaders)).status).toBe(200);
    h.identity.id = `${member}outsider`;
    expect((await call(DISCONNECT_UPSTREAM, 'DELETE', { ...selector(), appDid: otherApp })).status).toBe(200);
    expect((await database.select().from(connectors).where(eq(connectors.ownerDid, member)))
      .every(row => row.status === 'active')).toBe(true);
    h.identity.id = member;
    expect((await call(DISCONNECT_UPSTREAM, 'DELETE', { ...selector(), appDid: otherApp })).status).toBe(200);
    const after = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    expect(after.filter(row => row.status === 'revoked')).toHaveLength(1);
    h.app!.appDid = appDid;
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
  });
  it('refuses a different active, operator-approved app without writing against the selected member', async () => {
    await installUpstream();
    const otherAppDid = `did:imajin:otherapp${sequence}`;
    await database.insert(registryApps).values({
      id: `other_${sequence}`, appDid: otherAppDid, name: 'Other app', ownerDid: org,
      publicKey: keys.publicKey, callbackUrl: 'https://other.test/callback',
      approvedServiceScopes: [UPSTREAM_READ_SCOPE], upstreams: [declaration()],
    });
    h.app!.appDid = otherAppDid;
    await expectUpstreamRefused(403);
  });
  it('injects only inside the kernel, preserves upstream status/body but no headers, and signs member/app/org audit', async () => {
    await installUpstream();
    h.upstream.mockResolvedValue(new Response('{"items":[1]}', { status: 201, headers: {
      'x-debug-credential': h.secrets[0], 'set-cookie': 'private=upstream',
    } }));
    const response = await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders);
    expect(response).toMatchObject({ status: 200, body: { status: 201, body: '{"items":[1]}' } });
    expect(response.headers.get('x-debug-credential')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(requireAppAuth).toHaveBeenCalledWith(expect.anything(), { scope: UPSTREAM_READ_SCOPE });
    expect(h.upstream).toHaveBeenCalledWith(`${upstreamOrigin}/items`, {
      method: 'GET', body: undefined, headers: { 'X-API-Key': h.secrets[0], 'Content-Type': 'application/json' },
    }, { connector: 'app-upstream', timeoutMs: 30_000, allowPrivate: false });
    const logs = await database.select().from(attestations).where(eq(attestations.subjectDid, member));
    expect(logs.filter(row => (row.payload as { action: string }).action === 'call')).toHaveLength(1);
    expect(logs.at(-1)?.payload).toMatchObject({
      memberDid: member, appDid, orgContextDid: org, action: 'call', method: 'GET', reason: null, outcome: 'returned',
    });
    const [row] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    const [custody] = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.field, row.sealedKeyField!));
    expect(custody.subject).toBe(member);
    expect(custody).toMatchObject({ grantedTo: h.nodeDid, purpose: UPSTREAM_READ_SCOPE });
    expect(await fetchGrantSecret({ grantId: custody.id, granteeDid: appDid })).toEqual({ status: 'not_grantee' });
    await expect(loadAndUnseal(row.sealedKeyField!)).rejects.toThrow();
  });
  it.each(['GET', 'HEAD'])('allows %s with only the read grant', async method => {
    await installUpstream(false, false);
    expect((await call(UPSTREAM, 'POST', upstreamCall({ method }), serviceHeaders)).status).toBe(200);
  });
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('requires explicit per-app member and operator write grants for %s', async method => {
    await installUpstream();
    h.app!.scopes = [UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE];
    const input = upstreamCall({ method, reason: 'member-request', body: '{"action":"fixture"}' });
    await expectUpstreamRefused(403, input);
    await database.update(registryApps).set({ approvedServiceScopes: [UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE] }).where(eq(registryApps.appDid, appDid));
    await expectUpstreamRefused(403, input);
    await database.update(channelLinks).set({ scopes: [UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE] }).where(eq(channelLinks.did, member));
    h.app!.scopes = [UPSTREAM_READ_SCOPE];
    await expectUpstreamRefused(403, input);
    h.app!.scopes = [UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE];
    expect((await call(UPSTREAM, 'POST', input, serviceHeaders)).status).toBe(200);
    const logs = await database.select().from(attestations).where(eq(attestations.subjectDid, member));
    expect(logs.at(-1)?.payload).toMatchObject({ method, reason: 'member-request', outcome: 'returned', appDid });
    expect(h.upstream).toHaveBeenCalledTimes(1);
  });
  it('revokes an active app connection on personal disconnect and reconnects with fresh custody', async () => {
    await installUpstream();
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    expect((await call(DISCONNECT_UPSTREAM, 'DELETE', selector())).status).toBe(200);
    await expectUpstreamRefused(403);
    expect(h.upstream).toHaveBeenCalledTimes(1);
    expect((await call(CONNECT_UPSTREAM, 'POST', {
      ...selector(), origin: upstreamOrigin, secret: fakeSecret(), orgContextDid: org,
    })).status).toBe(201);
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    expect(h.upstream.mock.calls.at(-1)?.[1].headers['X-API-Key']).toBe(h.secrets[1]);
  });
  it.each(['revoked', 'suspended', 'removed', 'expired'])('denies connection status %s on the next call', async status => {
    await installUpstream();
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    await database.update(connectors).set(status === 'expired' ? { expiresAt: new Date(0) } : { status })
      .where(eq(connectors.ownerDid, member));
    await expectUpstreamRefused(403);
    expect(h.upstream).toHaveBeenCalledTimes(1);
  });
  it.each(['removed-member', 'suspended-org', 'suspended-member', 'revoked-consent', 'missing-scope', 'revoked-custody', 'expired-custody', 'inactive-app', 'revoked-app', 'no-operator-approval'])(
    'rechecks %s before each app call', async boundary => {
      await installUpstream();
      expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
      if (boundary === 'removed-member') await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, member));
      if (boundary === 'suspended-org' || boundary === 'suspended-member') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, boundary === 'suspended-org' ? org : member));
      if (boundary === 'revoked-consent') await database.update(channelLinks).set({ revokedAt: new Date() }).where(eq(channelLinks.did, member));
      if (boundary === 'missing-scope') await database.update(channelLinks).set({ scopes: [] }).where(eq(channelLinks.did, member));
      if (boundary === 'revoked-custody' || boundary === 'expired-custody') await database.update(vaultDelegationGrants)
        .set(boundary === 'expired-custody' ? { expiresAt: new Date(0) } : { status: 'revoked' }).where(eq(vaultDelegationGrants.subject, member));
      if (boundary === 'inactive-app') await database.update(registryApps).set({ status: 'revoked' }).where(eq(registryApps.appDid, appDid));
      if (boundary === 'revoked-app') await database.update(registryApps).set({ revokedAt: new Date() }).where(eq(registryApps.appDid, appDid));
      if (boundary === 'no-operator-approval') await database.update(registryApps).set({ approvedServiceScopes: [] }).where(eq(registryApps.appDid, appDid));
      await expectUpstreamRefused(403);
      expect(h.upstream).toHaveBeenCalledTimes(1);
    });
  it.each([{ path: '/other' }, { path: '/items', method: 'TRACE' }, { upstreamId: 'unknown' }])('refuses undeclared target %j', async extra => {
    await installUpstream();
    await expectUpstreamRefused(extra.method === 'TRACE' ? 400 : 403, upstreamCall(extra));
    expect(h.upstream).not.toHaveBeenCalled();
  });
  it('refuses a declared path with an undeclared HTTP method without writing an audit', async () => {
    await installUpstream(true, true, true, { ...declaration(), paths: [{ path: '/items', methods: ['GET'] }] });
    await expectUpstreamRefused(403, upstreamCall({ method: 'POST', reason: 'app-workflow' }));
    expect(h.upstream).not.toHaveBeenCalled();
  });
  it('binds custody to the member-approved destination and injection shape, not the current app declaration', async () => {
    await installUpstream();
    for (const changed of [{ origin: 'https://different.example' }, { credentialHeader: 'Authorization' }, { credentialPrefix: 'Bearer ' }]) {
      await call(DECLARE, 'PUT', { upstreams: [{ ...declaration(), ...changed }] }, serviceHeaders);
      await expectUpstreamRefused(403);
    }
    expect(h.upstream).not.toHaveBeenCalled();
  });
  it('disconnects even after app revocation, retaining connection and sealed history', async () => {
    await installUpstream();
    await database.update(registryApps).set({ status: 'revoked' }).where(eq(registryApps.appDid, appDid));
    expect((await call(DISCONNECT_UPSTREAM, 'DELETE', selector())).status).toBe(200);
    const [row] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    expect(row.status).toBe('revoked');
    expect((await vaultService.getHistory(row.sealedKeyField!))[0].deleted).toBe(true);
    await expectUpstreamRefused(403);
  });
  it.each(['raw', 'base64', 'escaped', 'exception'])('never releases %s credential echoes or provider exceptions', async encoding => {
    await installUpstream();
    const before = await database.select().from(attestations);
    const secret = h.secrets[0];
    if (encoding === 'exception') h.upstream.mockRejectedValue(new Error(secret));
    else h.upstream.mockResolvedValue(Response.json({
      echo: encoding === 'base64' ? Buffer.from(secret).toString('base64') : encoding === 'escaped' ? JSON.stringify(secret) : secret,
    }));
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(502);
    const after = await database.select().from(attestations);
    expect(after).toHaveLength(before.length + 1);
    expect(after.find(row => row.subjectDid === member && (row.payload as { action: string }).action === 'call')?.payload).toMatchObject({
      action: 'call', outcome: 'upstream-failed', appDid, memberDid: member, orgContextDid: org,
    });
    // afterEach additionally asserts every persisted row, app response, bus event and log is credential-free.
  });
  it('rejects a wrong member, another app, delegated token, and unauthenticated service', async () => {
    await installUpstream();
    await expectUpstreamRefused(403, upstreamCall({ memberDid: org }));
    h.app!.appDid = 'did:imajin:anotherapp';
    await expectUpstreamRefused(403);
    h.app!.appDid = appDid; h.app!.isServiceToken = false;
    await expectUpstreamRefused(403);
    expect((await call(DECLARE, 'PUT', { upstreams: [] }, serviceHeaders)).status).toBe(403);
    h.appError = true;
    await expectUpstreamRefused(403);
    expect(h.upstream).not.toHaveBeenCalled();
    await expect(invokeAppUpstream({ memberDid: org, appDid, serviceToken: true }, upstreamCall())).rejects.toThrow();
    await expect(invokeAppUpstream({ memberDid: member }, upstreamCall())).rejects.toThrow();
  });
  it('refuses mutation without a reason; keeps declarations on the authenticated app row with history', async () => {
    await installUpstream(true);
    await expectUpstreamRefused(400, upstreamCall({ method: 'POST' }));
    expect(h.upstream).not.toHaveBeenCalled();
    const logs = await database.select().from(attestations).where(eq(attestations.subjectDid, appDid));
    expect(logs[0].payload).toMatchObject({ action: 'upstreams-declared', appDid, upstreams: [declaration()] });
    await call(DECLARE, 'PUT', { upstreams: [] }, serviceHeaders);
    await expectUpstreamRefused(403);
    const [app] = await database.select().from(registryApps).where(eq(registryApps.appDid, appDid));
    expect(app.upstreams).toEqual([]);
    expect(await database.select().from(connectors).where(and(
      eq(connectors.provider, upstreamProvider(declaration())), eq(connectors.ownerDid, member),
    ))).toHaveLength(1);
  });
  it('exposes declarations and status only to a personal member, with no-store and CORS', async () => {
    await installUpstream();
    const query = new URLSearchParams(selector()).toString();
    const read = async (handler: typeof GET) => handler(new NextRequest(`https://kernel.test/connections/api/upstreams?${query}`));
    expect(await (await read(DECLARATION)).json()).toEqual({
      ...declaration(), permissions: upstreamPermissions(declaration()), binding: upstreamBinding(appDid, declaration()),
      operationPermissionCount: 7, queryPermissions: [],
      consentPermissions: upstreamPermissions(declaration()),
    });
    expect(await (await read(CONNECTION_STATUS)).json()).toMatchObject({ connected: true, orgContextDid: org });
    h.identity = { ...h.identity, actingAs: org };
    expect((await read(DECLARATION)).status).toBe(403);
    expect((await call(CONNECT_UPSTREAM, 'POST', {})).status).toBe(403);
    for (const handler of [DECLARE_OPTIONS, CONNECTION_OPTIONS, UPSTREAM_OPTIONS]) {
      expect((await handler(new NextRequest('https://kernel.test', { method: 'OPTIONS' }))).status).toBe(204);
    }
  });
  it('rejects stale member approval of the destination and malformed, oversized or injected bodies', async () => {
    await installUpstream();
    const before = await permanentState();
    expect((await call(CONNECT_UPSTREAM, 'POST', {
      ...selector(), origin: 'https://different.example', secret: fakeSecret(),
    })).status).toBe(409);
    expect((await call(UPSTREAM, 'POST', undefined, serviceHeaders, '{bad')).status).toBe(400);
    expect((await call(UPSTREAM, 'POST', undefined, serviceHeaders)).status).toBe(400);
    expect((await call(UPSTREAM, 'POST', { body: 'x'.repeat(17000) }, serviceHeaders)).status).toBe(413);
    expect((await call(DECLARE, 'PUT', { upstreams: [declaration()], appDid: org }, serviceHeaders)).status).toBe(400);
    expect(h.upstream).not.toHaveBeenCalled();
    expect(await permanentState()).toBe(before);
  });
  const approvedPaths = [
    { path: '/items', methods: ['GET', 'HEAD'] }, { path: '/me', methods: ['GET'] },
  ];
  it.each([
    ['changed-path', [{ path: '/other', methods: ['GET', 'HEAD'] }, approvedPaths[1]]],
    ['added-path', [...approvedPaths, { path: '/other', methods: ['GET'] }]],
    ['added-method', [{ path: '/items', methods: ['GET', 'HEAD', 'DELETE'] }, approvedPaths[1]]],
    ['removed-path', [approvedPaths[0]]],
    ['removed-method', [{ path: '/items', methods: ['GET'] }, approvedPaths[1]]],
  ] as const)('invalidates %s before unseal or audit until the member reconnects', async (_name, paths) => {
    await installUpstream(true, true, true, { ...declaration(), paths: structuredClone(approvedPaths) });
    expect((await readUpstreamStatus()).connected).toBe(true);
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    expect((await call(DECLARE, 'PUT', { upstreams: [{ ...declaration(), paths }] }, serviceHeaders)).status).toBe(200);
    expect(await readUpstreamStatus()).toMatchObject({
      connected: false, reconnectNeeded: true, consentedPermissions: ['GET /items', 'GET /me', 'HEAD /items'],
    });
    const readKey = vi.spyOn(vaultService, 'get');
    try {
      const refused = await expectUpstreamRefused(403);
      expect(refused.body).toEqual({ error: 'No active personal external MCP connection or grant' });
      expect(readKey).not.toHaveBeenCalled();
    } finally { readKey.mockRestore(); }
    expect((await call(CONNECT_UPSTREAM, 'POST', {
      ...selector(), origin: upstreamOrigin, secret: fakeSecret(), orgContextDid: org,
    })).status).toBe(201);
    expect((await readUpstreamStatus()).connected).toBe(true);
    expect((await call(UPSTREAM, 'POST', upstreamCall({ path: paths[0].path }), serviceHeaders)).status).toBe(200);
  });
  it.each(['unchanged', 'reordered'])('keeps an %s declaration connected and returns the plain-text approval list', async kind => {
    const connected = await installUpstream(false, true, true, { ...declaration(), paths: structuredClone(approvedPaths) });
    const permissions = ['GET /items', 'GET /me', 'HEAD /items'];
    expect(connected.body.permissions).toEqual(permissions);
    expect(await readUpstreamStatus()).toMatchObject({ connected: true, permissions });
    const paths = kind === 'unchanged' ? approvedPaths : [
      approvedPaths[1], { path: '/items', methods: ['HEAD', 'GET'] },
    ];
    expect((await call(DECLARE, 'PUT', { upstreams: [{ ...declaration(), paths }] }, serviceHeaders)).status).toBe(200);
    expect(await readUpstreamStatus()).toMatchObject({ connected: true, permissions });
    const before = await database.select().from(attestations);
    expect((await call(UPSTREAM, 'POST', upstreamCall(), serviceHeaders)).status).toBe(200);
    expect(await database.select().from(attestations)).toHaveLength(before.length + 1);
  });
});

describe('member upstream review metadata', () => {
  it('keeps Postman primary custody separate from app-bound custody in the shared registry', async () => {
    await installUpstream();
    await connect();
    expect((await call(DISCONNECT_UPSTREAM, 'DELETE', selector())).status).toBe(200);
    await expectUpstreamRefused(403);
    expect((await call(GET)).body.connected).toBe(true);
    const rows = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    expect(rows.find(row => row.provider === 'external-mcp-postman')).toMatchObject({ slot: 'primary', status: 'active' });
    expect(rows.find(row => row.provider === upstreamProvider(declaration()))?.status).toBe('revoked');
  });
  it('refuses a stale reviewed binding at the same destination before sealing or writes', async () => {
    await installUpstream();
    const binding = upstreamBinding(appDid, declaration());
    await call(DECLARE, 'PUT', { upstreams: [{ ...declaration(), paths: [{ path: '/new', methods: ['GET'] }] }] }, serviceHeaders);
    const before = await permanentState();
    expect((await call(CONNECT_UPSTREAM, 'POST', {
      ...selector(), origin: upstreamOrigin, binding, secret: fakeSecret(),
    })).status).toBe(409);
    expect(await permanentState()).toBe(before);
    expect((await call(CONNECT_UPSTREAM, 'POST', {
      ...selector(), origin: upstreamOrigin, binding: 'invalid', secret: fakeSecret(),
    })).status).toBe(400);
    expect(await permanentState()).toBe(before);
  });
  it('returns no consent for a new member and retains consent history after disconnect without reconnect-needed', async () => {
    await installUpstream();
    const readKey = vi.spyOn(vaultService, 'get');
    try {
      expect(await readUpstreamStatus()).toMatchObject({ connected: true, reconnectNeeded: false, consentedPermissions: upstreamPermissions(declaration()) });
      expect(readKey).not.toHaveBeenCalled();
      await call(DISCONNECT_UPSTREAM, 'DELETE', selector());
      expect(await readUpstreamStatus()).toMatchObject({
        connected: false, reconnectNeeded: false, consentedPermissions: upstreamPermissions(declaration()),
      });
      h.identity.id = `${member}other`;
      expect(await readUpstreamStatus()).toMatchObject({ connected: false, reconnectNeeded: false, consentedPermissions: [] });
    } finally { readKey.mockRestore(); }
  });
  it.each(['actingAs', 'actingFor', 'agent', 'agent-capable', 'non-actor', 'unauthenticated'])(
    'refuses %s sessions on every member upstream read and mutation', async boundary => {
      await installUpstream();
      if (boundary === 'actingAs') h.identity.actingAs = org;
      if (boundary === 'actingFor') h.identity.actingFor = org;
      if (boundary === 'agent') h.identity.subtype = 'agent';
      if (boundary === 'agent-capable') h.identity.subtype = 'presence';
      if (boundary === 'non-actor') h.identity.scope = 'business';
      if (boundary === 'unauthenticated') h.authError = true;
      const expected = boundary === 'unauthenticated' ? 401 : 403;
      const before = await permanentState();
      const url = `https://kernel.test/connections/api/upstreams?${new URLSearchParams(selector())}`;
      for (const handler of [DECLARATION, CONNECTION_STATUS]) {
        expect((await handler(new NextRequest(url))).status).toBe(expected);
      }
      expect((await call(CONNECT_UPSTREAM, 'POST', {
        ...selector(), origin: upstreamOrigin, secret: fakeSecret(),
      })).status).toBe(expected);
      expect((await call(DISCONNECT_UPSTREAM, 'DELETE', selector())).status).toBe(expected);
      expect(await permanentState()).toBe(before);
    },
  );
});

async function asOrg(role = 'admin') {
  await database.update(identityMembers).set({ role }).where(eq(identityMembers.memberDid, member));
  h.identity = { id: member, scope: 'actor', subtype: 'human', actingAs: org, actingAsRole: role };
}
async function orgRequest(method = 'GET', provider = 'anthropic', input?: unknown, raw?: string) {
  const handler = method === 'POST' ? ORG_LOAD : method === 'DELETE' ? ORG_REMOVE : ORG_GET;
  const response = await handler(new NextRequest(`https://kernel.test/connections/api/org-held/${provider}`, {
    method, ...(input === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(input) }),
  }), { params: Promise.resolve({ provider }) });
  const body = await response.json();
  h.outputs.push(body);
  return { status: response.status, body, headers: response.headers };
}
function orgKey() {
  // Generated test-only bytes, never a provider credential or snapshot.
  const secret = `fixture_${generateKeypair().publicKey}`;
  h.secrets.push(secret);
  return { secret };
}
async function migrateLegacyConnections() {
  await client.transaction(async tx => {
    await tx.exec(readFileSync('migrations/0240_connectors_purpose_normalise.sql', 'utf8'));
  });
}
async function orgRows() {
  return database.select().from(connectors).where(eq(connectors.ownerDid, org));
}
async function changeOrgBoundary(boundary: string) {
  const changes: Record<string, () => unknown> = {
    member: () => database.update(identityMembers).set({ role: 'member' }).where(eq(identityMembers.memberDid, member)),
    maintainer: () => database.update(identityMembers).set({ role: 'maintainer' }).where(eq(identityMembers.memberDid, member)),
    agent: () => database.update(identityMembers).set({ role: 'agent' }).where(eq(identityMembers.memberDid, member)),
    removed: () => database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, member)),
    restricted: () => database.update(identityMembers).set({ allowedServices: ['auth'] }).where(eq(identityMembers.memberDid, member)),
    'suspended-org': () => database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, org)),
    'suspended-actor': () => database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, member)),
    'foreign-org': () => { h.identity.actingAs = 'did:imajin:foreignorg'; },
    'missing-org': () => database.update(identities).set({ id: `${org}missing` }).where(eq(identities.id, org)),
    personal: () => database.update(identities).set({ scope: 'actor' }).where(eq(identities.id, org)),
    delegated: () => { h.identity.actingFor = member; },
    'agent-session': () => { h.identity.subtype = 'agent'; },
    'agent-in-db': () => database.update(identities).set({ subtype: 'agent' }).where(eq(identities.id, member)),
    'no-act-as': () => { h.identity.actingAs = undefined; },
    'session-member': () => { h.identity.actingAsRole = 'member'; },
    unauthenticated: () => { h.authError = true; },
  };
  await changes[boundary]();
}
describe('org-held member grants: durable lifecycle and live metadata contract', () => {
  const grantee = () => `${member}grantee`;
  const context = (provider = 'anthropic') => ({ memberDid: grantee(), orgDid: org, actingDid: org, provider });
  async function prepare(provider = 'anthropic') {
    await asOrg('owner');
    await orgRequest('POST', provider, orgKey());
    await database.insert(identities).values({ id: grantee(), publicKey: keys.publicKey, scope: 'actor' });
    await database.insert(identityMembers).values({ identityDid: org, memberDid: grantee(), role: 'member' });
  }
  async function grantRequest(method = 'POST', provider = 'anthropic', input: unknown = { memberDid: grantee(), reason: 'Approved service access' }, raw?: string) {
    const handler = method === 'GET' ? MEMBER_GRANTS : method === 'DELETE' ? REVOKE_MEMBER : GRANT_MEMBER;
    const response = await handler(new NextRequest(`https://kernel.test/connections/api/org-held/${provider}/grants`, {
      method, ...(method === 'GET' ? {} : { body: raw ?? JSON.stringify(input) }),
    }), { params: Promise.resolve({ provider }) });
    const body = await response.json();
    h.outputs.push(body);
    return { status: response.status, body, headers: response.headers };
  }
  async function grants() {
    return database.select().from(orgConnectionMemberGrants).where(eq(orgConnectionMemberGrants.orgDid, org));
  }
  async function expectDenied(overrides: Partial<ReturnType<typeof context>> = {}) {
    await expect(requireOrgConnectionMemberGrant({ ...context(), ...overrides })).rejects.toMatchObject({
      status: 403, message: expect.stringMatching(/org-connection member grant|No active connection/),
    });
  }

  it.each(['family', 'actor'])('uses a live grant held by a %s DID without classifying it from scope', async scope => {
    await prepare();
    await grantRequest();
    await database.update(identities).set({ scope }).where(eq(identities.id, org));
    expect(await requireOrgConnectionMemberGrant(context())).toMatchObject({ orgDid: org, memberDid: grantee() });
    await database.update(orgConnectionMemberGrants).set({ revokedAt: new Date() })
      .where(eq(orgConnectionMemberGrants.memberDid, grantee()));
    await expectDenied();
  });

  it.each(['anthropic', 'warp'])('migrates %s legacy rows before column-only reads without a personal fallback', async provider => {
    await prepare(provider);
    const [connection] = await orgRows();
    await database.update(connectors).set({ provider: `org-held-${provider}` })
      .where(eq(connectors.id, connection.id));
    await migrateLegacyConnections();
    await database.insert(connectors).values({
      id: `personal_${sequence}`, ownerDid: grantee(), provider, slot: 'primary',
      channel: provider, connectorDid: h.nodeDid, sealedKeyField: 'personal-reference',
    });
    expect((await grantRequest('POST', provider)).status).toBe(200);
    expect(await requireOrgConnectionMemberGrant(context(provider))).toMatchObject({ connectionId: connection.id });
    const store = await vi.importActual<typeof import('../connector-registry-store')>('../connector-registry-store');
    expect(await store.readConnectorRegistration(org, provider, 'primary')).toMatchObject({
      id: connection.id, ownerDid: org,
    });
    for (const spelling of [provider]) {
      await database.insert(orgConnectionSuspensions).values({
        orgDid: org, memberDid: grantee(), provider: spelling, suspendedAt: new Date(),
      });
      await expect(requireOrgConnectionMemberGrant(context(provider)))
        .rejects.toMatchObject({ code: 'connection_suspended' });
      await database.update(orgConnectionSuspensions).set({ suspendedAt: null })
        .where(eq(orgConnectionSuspensions.provider, spelling));
    }
  });

  it.each(['anthropic', 'warp'])('grants %s without custody access, retains signed provenance and idempotent revoke/regrant history', async provider => {
    await prepare(provider);
    const vaultBefore = structuredClone(h.vault);
    const custodyBefore = await database.select().from(vaultDelegationGrants);
    const read = vi.spyOn(vaultService, 'get');
    try {
      expect(await grantRequest('POST', provider)).toMatchObject({ status: 200, body: { changed: true } });
      expect(await grantRequest('POST', provider)).toMatchObject({ status: 200, body: { changed: false } });
      const [grant] = await grants();
      expect(grant).toMatchObject({ orgDid: org, memberDid: grantee(), provider, grantedByDid: member, revokedAt: null });
      const authorization = await requireOrgConnectionMemberGrant(context(provider));
      expect(Object.keys(authorization).sort()).toEqual(['connectionId', 'grantId', 'grantedAt', 'memberDid', 'orgDid', 'provider']);
      expect(authorization).toMatchObject({ grantId: grant.id, memberDid: grantee(), orgDid: org, provider });
      const listed = await grantRequest('GET', provider);
      expect(listed.status).toBe(200);
      expect(listed.body.grants).toHaveLength(1);
      expect(listed.body.grants[0]).toMatchObject({ connectionId: authorization.connectionId, slot: 'primary', resolves: true });
      expect(listed.headers.get('cache-control')).toBe('private, no-store');
      expect(await grantRequest('DELETE', provider)).toMatchObject({ status: 200, body: { changed: true } });
      await expect(requireOrgConnectionMemberGrant(context(provider))).rejects.toMatchObject({ status: 403 });
      const [revoked] = await grants();
      expect(revoked).toMatchObject({ revokedByDid: member, revocationReason: 'Approved service access', revokedAt: expect.any(Date) });
      expect(await grantRequest('DELETE', provider)).toMatchObject({ status: 200, body: { changed: false } });
      expect(await grantRequest('POST', provider)).toMatchObject({ status: 200, body: { changed: true } });
      const history = await grants();
      expect(history).toHaveLength(2);
      expect(history.find(row => row.id === revoked.id)).toEqual(revoked);
      expect(history.find(row => !row.revokedAt)?.id).not.toBe(revoked.id);
      const events = await database.select().from(orgConnectionEvents).where(eq(orgConnectionEvents.orgDid, org));
      expect(events.map(event => event.action)).toEqual(['granted', 'grant-revoked', 'granted']);
      for (const event of events) {
        const [proof] = await database.select().from(attestations).where(eq(attestations.id, event.attestationId));
        expect(proof.payload).toMatchObject({ actorDid: member, memberDid: grantee(), orgDid: org, grantId: expect.any(String) });
        expect(crypto.verifySync(proof.signature, canonicalize({
          subject_did: proof.subjectDid, type: proof.type, context_id: proof.contextId,
          context_type: proof.contextType, payload: proof.payload, issued_at: proof.issuedAt.getTime(),
        }), keys.publicKey)).toBe(true);
      }
      const beforeReplay = await permanentState();
      await client.exec(readFileSync('migrations/0230_org_connection_member_grants.sql', 'utf8'));
      expect(await permanentState()).toBe(beforeReplay);
      expect(read).not.toHaveBeenCalled();
      expect(h.vault).toEqual(vaultBefore);
      expect(await database.select().from(vaultDelegationGrants)).toEqual(custodyBefore);
    } finally { read.mockRestore(); }
  });

  it.each(['human', 'device', 'agent', 'presence'])('member-grant route keeps %s session eligibility explicit', async subtype => {
    await prepare();
    h.identity.subtype = subtype;
    const before = await permanentState();
    const transactions = h.transactionsStarted;
    const response = await grantRequest('GET');
    if (subtype === 'human' || subtype === 'device') {
      expect(response).toMatchObject({ status: 200, body: { grants: [] } });
    } else {
      expect(response).toMatchObject({ status: 403, body: { error: 'Organization admin act-as required' } });
      expect(h.transactionsStarted).toBe(transactions);
    }
    expect(await permanentState()).toBe(before);
  });

  it.each(['human', 'device', 'agent', 'presence'])('member-grant policy keeps %s grantee eligibility explicit', async subtype => {
    await prepare();
    expect((await grantRequest()).status).toBe(200);
    await database.update(identities).set({ subtype }).where(eq(identities.id, grantee()));
    const before = await permanentState();
    if (subtype === 'human' || subtype === 'device') {
      expect((await grantRequest()).status).toBe(200);
      expect(await requireOrgConnectionMemberGrant(context())).toMatchObject({ memberDid: grantee() });
    } else {
      expect((await grantRequest()).status).toBe(403);
      await expect(requireOrgConnectionMemberGrant(context()))
        .rejects.toMatchObject({ status: 403, code: 'org_membership_required' });
    }
    expect(await permanentState()).toBe(before);
  });

  async function prepareTwoGrants() {
    await prepare();
    await orgRequest('POST', 'warp', orgKey());
    await grantRequest();
    await grantRequest('POST', 'warp');
    return grants();
  }

  it('revokes N grants in one update and batch-inserts N signed proofs and N correctly linked events', async () => {
    const issued = await prepareTwoGrants();
    await database.transaction(async tx => {
      const update = vi.spyOn(tx, 'update');
      const insert = vi.spyOn(tx, 'insert');
      await revokeRemovedMemberOrgGrants(tx, org, grantee(), member);
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(orgConnectionMemberGrants);
      expect(insert.mock.calls.map(([table]) => table)).toEqual([attestations, orgConnectionEvents]);
    });
    const revoked = await grants();
    expect(revoked).toHaveLength(issued.length);
    expect(revoked.every(row => row.revokedAt && row.revokedByDid === member)).toBe(true);
    const events = (await database.select().from(orgConnectionEvents).where(eq(orgConnectionEvents.orgDid, org)))
      .filter(event => event.action === 'grant-revoked');
    expect(events).toHaveLength(issued.length);
    expect(new Set(events.map(event => event.attestationId)).size).toBe(issued.length);
    const proofs = await database.select().from(attestations).where(inArray(attestations.id, events.map(event => event.attestationId)));
    expect(proofs).toHaveLength(issued.length);
    expect(new Set(proofs.map(proof => (proof.payload as { grantId: string }).grantId))).toEqual(new Set(issued.map(row => row.id)));
    for (const event of events) {
      const proof = proofs.find(row => row.id === event.attestationId)!;
      const grant = revoked.find(row => row.id === (proof.payload as { grantId: string }).grantId)!;
      expect(proof.payload).toMatchObject({
        id: event.id, grantId: grant.id, orgDid: org, memberDid: grantee(), connectionId: grant.connectionId,
        provider: grant.provider, actorDid: member, action: 'grant-revoked', reason: 'Organization membership removed',
      });
      expect(crypto.verifySync(proof.signature, canonicalize({
        subject_did: proof.subjectDid, type: proof.type, context_id: proof.contextId,
        context_type: proof.contextType, payload: proof.payload, issued_at: proof.issuedAt.getTime(),
      }), keys.publicKey)).toBe(true);
    }
  });

  it.each([1, 2])('does not write evidence for %i already-revoked rows in a stale selection', async staleCount => {
    const issued = await prepareTwoGrants();
    const staleIds = new Set(issued.slice(0, staleCount).map(row => row.id));
    await database.transaction(async tx => {
      // Simulate the database changing after selection but before the guarded UPDATE.
      await tx.update(orgConnectionMemberGrants).set({
        revokedAt: new Date(), revokedByDid: 'did:imajin:previous-admin', revocationReason: 'Earlier revoke',
      }).where(inArray(orgConnectionMemberGrants.id, [...staleIds]));
      const staleSelectionTx = new Proxy(tx, {
        get(target, property) {
          if (property === 'select') return () => ({ from: () => ({ where: async () => issued }) });
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await revokeRemovedMemberOrgGrants(staleSelectionTx, org, grantee(), member);
    });
    const events = (await database.select().from(orgConnectionEvents).where(eq(orgConnectionEvents.orgDid, org)))
      .filter(event => event.action === 'grant-revoked');
    expect(events).toHaveLength(issued.length - staleCount);
    const proofs = (await database.select().from(attestations).where(eq(attestations.contextId, org)))
      .filter(proof => (proof.payload as { action?: string }).action === 'grant-revoked');
    expect(proofs).toHaveLength(issued.length - staleCount);
    expect(proofs.some(proof => staleIds.has((proof.payload as { grantId: string }).grantId))).toBe(false);
    const revoked = await grants();
    expect(revoked.filter(row => staleIds.has(row.id)).every(row =>
      row.revokedByDid === 'did:imajin:previous-admin' && row.revocationReason === 'Earlier revoke')).toBe(true);
  });

  it('rolls back all batch revocations and membership removal when the attestation insert fails', async () => {
    await prepareTwoGrants();
    const before = await permanentState();
    await client.exec(`ALTER TABLE auth.attestations ADD CONSTRAINT reject_org_grant_proof
      CHECK (context_type IS DISTINCT FROM 'org-connections') NOT VALID`);
    try {
      await expect(removeGroupController(org, { id: member }, grantee())).rejects.toThrow();
      expect(await permanentState()).toBe(before);
      expect((await grants()).every(row => row.revokedAt === null)).toBe(true);
    } finally {
      await client.exec('ALTER TABLE auth.attestations DROP CONSTRAINT reject_org_grant_proof');
    }
  });

  it('cascade revokes only the removed member across org-held services and preserves other members, org custody and personal access', async () => {
    await prepare();
    await orgRequest('POST', 'warp', orgKey());
    await grantRequest();
    await grantRequest('POST', 'warp');
    await grantRequest('POST', 'anthropic', { memberDid: member, reason: 'Owner also granted' });
    h.identity = { id: grantee(), scope: 'actor', subtype: 'human' };
    expect((await connect()).status).toBe(201);
    h.identity = { id: member, scope: 'actor', subtype: 'human', actingAs: org, actingAsRole: 'owner' };
    const orgBefore = await orgRows();
    const custodyBefore = await database.select().from(vaultDelegationGrants);
    const vaultBefore = structuredClone(h.vault);
    await removeGroupController(org, { id: member }, grantee());
    const history = await grants();
    expect(history.filter(row => row.memberDid === grantee())).toHaveLength(2);
    expect(history.filter(row => row.memberDid === grantee()).every(row =>
      row.revokedAt && row.revokedByDid === member && row.revocationReason === 'Organization membership removed')).toBe(true);
    expect(history.find(row => row.memberDid === member)?.revokedAt).toBeNull();
    await expectDenied();
    expect(await requireOrgConnectionMemberGrant({ ...context(), memberDid: member })).toMatchObject({ memberDid: member });
    expect(await orgRows()).toEqual(orgBefore);
    expect(h.vault).toEqual(vaultBefore);
    expect(await database.select().from(vaultDelegationGrants)).toEqual(custodyBefore);
    await database.update(identityMembers).set({ removedAt: null }).where(eq(identityMembers.memberDid, grantee()));
    await expectDenied();
    h.identity = { id: grantee(), scope: 'actor', subtype: 'human' };
    const [personal] = await database.select().from(connectors).where(eq(connectors.ownerDid, grantee()));
    await database.update(connectors).set({ orgContextDid: null }).where(eq(connectors.id, personal.id));
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
  });

  it.each(['member', 'maintainer', 'agent', 'removed', 'restricted', 'suspended-org', 'suspended-actor', 'foreign-org',
    'missing-org', 'personal', 'delegated', 'agent-session', 'agent-in-db', 'no-act-as', 'session-member', 'unauthenticated'])(
    'rejects %s for grant/revoke/list with stale session claims and no writes', async boundary => {
      await prepare();
      await grantRequest();
      await changeOrgBoundary(boundary);
      const before = await permanentState();
      for (const method of ['POST', 'DELETE', 'GET']) {
        expect((await grantRequest(method)).status).toBe(boundary === 'unauthenticated' ? 401 : 403);
      }
      expect(await permanentState()).toBe(before);
    });

  it.each([null, [], {}, { memberDid: 'bad', reason: 'Policy' }, { memberDid: 'did:imajin:bad value', reason: 'Policy' },
    { memberDid: `did:imajin:${'a'.repeat(257)}`, reason: 'Policy' }, { memberDid: 3, reason: 'Policy' },
    { reason: 'Policy' }, { memberDid: 'did:imajin:member' }, { memberDid: 'did:imajin:member', reason: '' },
    { memberDid: 'did:imajin:member', reason: ' ' }, { memberDid: 'did:imajin:member', reason: 3 },
    { memberDid: 'did:imajin:member', reason: 'a'.repeat(501) },
    { memberDid: 'did:imajin:member', reason: 'Policy', orgDid: 'did:imajin:spoof' },
  ])('rejects invalid grant body %# without writes', async raw => {
    await prepare();
    const before = await permanentState();
    for (const method of ['POST', 'DELETE']) expect((await grantRequest(method, 'anthropic', raw)).status).toBe(400);
    expect(await permanentState()).toBe(before);
  });

  it('rejects invalid JSON, oversized bodies and unsupported methods; exposes no internal failures', async () => {
    await prepare();
    expect((await grantRequest('POST', 'anthropic', undefined, '{')).status).toBe(400);
    expect((await grantRequest('POST', 'anthropic', { reason: 'a'.repeat(17000) })).status).toBe(413);
    const response = await orgConnectionMemberGrantRoute(new NextRequest('https://kernel.test', { method: 'PATCH' }), 'anthropic');
    expect(response.status).toBe(405);
    expect((await GRANT_OPTIONS(new NextRequest('https://kernel.test', { method: 'OPTIONS' }))).status).toBe(204);
    expect(await grants()).toEqual([]);
    expect(requireAuth).toHaveBeenCalledWith(expect.anything(), { sessionOnly: true, service: 'connections' });
  });

  it.each(['missing-member', 'removed-member', 'agent-member', 'suspended-member', 'no-connection', 'revoked-connection', 'expired-connection',
    'removed-connection', 'no-field', 'no-provenance'])('cannot grant against %s', async boundary => {
    await prepare();
    if (boundary === 'missing-member') await database.update(identityMembers).set({ memberDid: `${grantee()}other` }).where(eq(identityMembers.memberDid, grantee()));
    if (boundary === 'removed-member') await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, grantee()));
    if (boundary === 'agent-member') await database.update(identities).set({ subtype: 'agent' }).where(eq(identities.id, grantee()));
    if (boundary === 'suspended-member') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, grantee()));
    if (boundary === 'no-connection') await database.update(connectors).set({ ownerDid: `${org}other` }).where(eq(connectors.ownerDid, org));
    if (boundary === 'revoked-connection') await database.update(connectors).set({ status: 'revoked', revokedAt: new Date() }).where(eq(connectors.ownerDid, org));
    if (boundary === 'expired-connection') await database.update(connectors).set({ expiresAt: new Date(0) }).where(eq(connectors.ownerDid, org));
    if (boundary === 'removed-connection') await database.update(connectors).set({ status: 'removed' }).where(eq(connectors.ownerDid, org));
    if (boundary === 'no-field') await database.update(connectors).set({ sealedKeyField: null }).where(eq(connectors.ownerDid, org));
    if (boundary === 'no-provenance') await database.update(connectors).set({ loadedAt: null }).where(eq(connectors.ownerDid, org));
    const before = await permanentState();
    const response = await grantRequest();
    expect([403, 404, 409]).toContain(response.status);
    expect(await permanentState()).toBe(before);
  });

  it('fails closed on each live boundary, without caching across grant, suspension or membership changes', async () => {
    await prepare();
    await expectDenied();
    await grantRequest();
    await expectDenied({ actingDid: member });
    await expectDenied({ memberDid: org });
    await expectDenied({ memberDid: '' });
    await expectDenied({ orgDid: '' });
    await expectDenied({ orgDid: `${org}foreign`, actingDid: `${org}foreign` });
    await expectDenied({ provider: 'warp' });
    // Holding is scope-independent; active standing still gates every grant.
    await database.update(identities).set({ scope: 'actor' }).where(eq(identities.id, org));
    expect(await requireOrgConnectionMemberGrant(context())).toMatchObject({ memberDid: grantee() });
    await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, org));
    await expectDenied();
    await database.update(identities).set({ scope: 'business', suspendedAt: null }).where(eq(identities.id, org));
    await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, grantee()));
    await expectDenied();
    await database.update(identityMembers).set({ removedAt: null }).where(eq(identityMembers.memberDid, grantee()));
    await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, grantee()));
    await expectDenied();
    await database.update(identities).set({ suspendedAt: null }).where(eq(identities.id, grantee()));
    await call(ORG_CHANGE, 'POST', { provider: 'anthropic', action: 'suspend', reason: 'Service paused' });
    await expectDenied();
    await call(ORG_CHANGE, 'POST', { provider: 'anthropic', action: 'resume', reason: 'Service resumed' });
    expect(await requireOrgConnectionMemberGrant(context())).toMatchObject({ memberDid: grantee() });
    await orgRequest('DELETE');
    await expectDenied();
  });

  it('preserves history and authority atomically when signing fails during grant, revoke or removal', async () => {
    await prepare();
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    const beforeGrant = await permanentState();
    expect(await grantRequest()).toMatchObject({ status: 503, body: { error: 'Organization member grants unavailable' } });
    expect(await permanentState()).toBe(beforeGrant);
    vi.stubEnv('AUTH_PRIVATE_KEY', keys.privateKey);
    await grantRequest();
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    const beforeRevoke = await permanentState();
    expect((await grantRequest('DELETE')).status).toBe(503);
    await expect(removeGroupController(org, { id: member }, grantee())).rejects.toThrow();
    expect(await permanentState()).toBe(beforeRevoke);
  });

  it('isolates provider/org/connection rows and enforces the active uniqueness index while retaining revoked rows', async () => {
    await prepare();
    await grantRequest();
    const [row] = await grants();
    await expect(database.insert(orgConnectionMemberGrants).values({ ...row, id: `${row.id}duplicate` })).rejects.toThrow();
    expect((await grantRequest('GET', 'warp')).body).toEqual({ grants: [] });
    await database.update(orgConnectionMemberGrants).set({ connectionId: `${row.connectionId}foreign` }).where(eq(orgConnectionMemberGrants.id, row.id));
    await expectDenied();
    await database.update(orgConnectionMemberGrants).set({ connectionId: row.connectionId, orgDid: `${org}foreign` }).where(eq(orgConnectionMemberGrants.id, row.id));
    await expectDenied();
    expect((await grantRequest('GET')).body).toEqual({ grants: [] });
    await database.update(identityMembers).set({ role: 'member' }).where(eq(identityMembers.memberDid, member));
    await expect(listOrgConnectionMemberGrants({ orgDid: org, actorDid: member }, 'anthropic')).rejects.toMatchObject({ status: 403 });
  });
});

describe('/jin Anthropic seal human provenance (#3313)', () => {
  it('re-seals an existing unprovenanced /jin row through normal writes, retaining the old custody history', async () => {
    await prepare();
    const field = `anthropic-api-key:${org}`;
    await sealAndStoreV2(field, orgKey().secret);
    const store = await vi.importActual<typeof import('../connector-registry-store')>('../connector-registry-store');
    await store.recordConnectorRegistration({ ownerDid: org, provider: 'anthropic', sealedKeyField: field });
    const [before] = await orgRows();
    expect(before.loadedByDid).toBeNull();
    expect((await seal()).status).toBe(201);
    expect(await orgRows()).toEqual([expect.objectContaining({ id: before.id, loadedByDid: member, loadedAt: expect.any(Date) })]);
    const custody = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.field, field));
    expect(custody.some(grant => grant.subject === h.nodeDid && grant.status === 'superseded')).toBe(true);
    expect(custody.some(grant => grant.subject === org && grant.grantedTo === h.nodeDid && grant.status === 'active')).toBe(true);
  });

  it.each([true, false])('resolves the actual /jin org seal through real vault crypto with assignedAgent=%s', async assigned => {
    await prepare();
    expect((await seal()).status).toBe(201);
    const agentDid = `${member}agent`;
    if (assigned) {
      await database.insert(identities).values({
        id: agentDid, publicKey: keys.publicKey, scope: 'actor', subtype: 'agent',
      });
      await database.insert(identityMembers).values({
        identityDid: org, memberDid: agentDid, role: 'agent', allowedServices: ['infer'],
      });
    } else {
      await changeOrgConnectionMemberGrant({ orgDid: org, actorDid: member }, 'anthropic', {
        memberDid: member, reason: 'Test org inference',
      }, 'grant');
    }
    const brain = await resolveOrgHeldBrain({
      memberDid: assigned ? agentDid : member, orgDid: org,
      ...(assigned ? { assignedAgentDid: agentDid } : {}),
    }, 'claude-test');
    expect(credentialHash(brain.apiKey)).toBe(credentialHash(h.secrets.at(-1)!));
    expect(brain.credentialDid).toBe(org);
    expect(brain.orgUsage?.connectionId).toBe((await orgRows())[0].id);
  });

  async function seal() {
    const { secret } = orgKey();
    return sealAnthropicToken(new NextRequest('https://kernel.test/anthropic/api/token', {
      method: 'POST', headers: { 'x-acting-as': org },
      body: JSON.stringify({ token: secret, loadedByDid: org, loadedAt: new Date(0) }),
    }));
  }
  async function prepare() {
    await asOrg();
    await database.update(identities).set({ subtype: 'human' }).where(eq(identities.id, member));
  }

  it('seals under the org DID and records the authenticated human and time, then refreshes both on re-seal', async () => {
    await prepare();
    const before = new Date();
    expect((await seal()).status).toBe(201);
    const [row] = await orgRows();
    expect(row).toMatchObject({
      ownerDid: org, provider: 'anthropic', slot: 'primary', sealedKeyField: `anthropic-api-key:${org}`,
      loadedByDid: member, loadedAt: expect.any(Date),
    });
    expect(row.loadedAt!.getTime()).toBeGreaterThanOrEqual(before.getTime());
    await database.update(connectors).set({ loadedByDid: 'did:imajin:previous-human', loadedAt: new Date(0) })
      .where(eq(connectors.id, row.id));
    expect((await seal()).status).toBe(201);
    expect(await orgRows()).toEqual([expect.objectContaining({
      id: row.id, loadedByDid: member, loadedAt: expect.any(Date),
    })]);
    expect((await orgRows())[0].loadedAt!.getTime()).toBeGreaterThanOrEqual(before.getTime());
  });

  it.each([false, true])('does not invent org loader provenance for a personal seal with delegated=%s', async delegated => {
    await prepare();
    h.identity.actingAs = undefined;
    if (delegated) h.identity.actingFor = member;
    const response = await seal();
    expect(response.status).toBe(201);
    expect(await orgRows()).toEqual([]);
    const [personal] = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    expect(personal).toMatchObject({
      provider: 'anthropic', sealedKeyField: `anthropic-api-key:${member}`, loadedByDid: null, loadedAt: null,
    });
  });

  it.each(['member', 'removed', 'restricted', 'suspended-org', 'suspended-actor', 'agent-session', 'agent-in-db'])(
    'refuses an org seal for %s before custody or provenance writes', async boundary => {
      await prepare();
      await changeOrgBoundary(boundary);
      const before = await permanentState();
      expect((await seal()).status).toBe(403);
      expect(await permanentState()).toBe(before);
    },
  );

  it('refuses a pure app credential without attributing the load to an org or service', async () => {
    await prepare();
    await installApp();
    h.authError = true;
    const before = await permanentState();
    expect((await seal()).status).toBe(401);
    expect(await permanentState()).toBe(before);
  });
});

describe('org-held service keys: real SQL, signatures and private vault custody', () => {
  it.each(['anthropic', 'warp'])('keeps migrated %s rows readable, replaceable and revocable under the original id', async provider => {
    await asOrg();
    await orgRequest('POST', provider, orgKey());
    const [original] = await orgRows();
    await database.update(connectors).set({ provider: `org-held-${provider}` })
      .where(eq(connectors.id, original.id));
    await migrateLegacyConnections();
    expect(await orgRequest('GET', provider)).toMatchObject({ status: 200, body: { provider, status: 'loaded' } });
    expect(await memberStatus()).toMatchObject({
      status: 200, body: { connections: [expect.objectContaining({ provider, status: 'loaded' })] },
    });
    expect((await orgRequest('POST', provider, orgKey())).status).toBe(409);
    expect((await orgRequest('DELETE', provider)).status).toBe(200);
    expect((await orgRequest('POST', provider, orgKey())).status).toBe(201);
    expect(await orgRows()).toEqual([expect.objectContaining({ id: original.id, provider })]);
    expect((await orgRequest('DELETE', provider)).status).toBe(200);
    expect((await orgRequest('GET', provider)).status).toBe(404);
    expect(await orgRows()).toHaveLength(1);
  });

  it('exposes conflicting billing rows rather than hiding them, excluding unrelated upstream slots', async () => {
    await asOrg();
    for (const provider of ['anthropic', 'warp', 'gemini']) await orgRequest('POST', provider, orgKey());
    const [source] = await orgRows();
    for (const provider of ['anthropic', 'openai']) {
      await database.insert(connectors).values({
        ...source, id: `excluded_${provider}_${sequence}`, provider, purpose: 'billing',
        ...(provider === 'anthropic' ? { loadedAt: null, loadedByDid: null } : {}),
      });
    }
    await database.insert(connectors).values({
      ...source, id: `excluded_upstream_${sequence}`, provider: 'api.example.test',
      upstreamBinding: 'fixture-binding', slot: 'fixture-binding',
    });
    expect((await call(ORG_LIST)).body.connections.map((row: { provider: string }) => row.provider).sort())
      .toEqual(['anthropic', 'anthropic', 'gemini', 'openai', 'warp']);
    expect((await memberStatus()).body.connections.map((row: { provider: string }) => row.provider).sort())
      .toEqual(['anthropic', 'gemini', 'openai', 'warp']);
    expect((await call(ORG_LIST)).body.connections).toEqual(expect.arrayContaining([
      expect.objectContaining({ connectionId: `excluded_anthropic_${sequence}`, status: 'requires-reseal' }),
    ]));
    expect((await orgRequest('GET', 'anthropic')).status).toBe(409);
  });
  it('shares one Anthropic provider row with the ordinary seal projection and revocation', async () => {
    await asOrg();
    await orgRequest('POST', 'anthropic', orgKey());
    const [loaded] = await orgRows();
    const store = await vi.importActual<typeof import('../connector-registry-store')>('../connector-registry-store');
    const field = `anthropic-api-key:${org}`;
    await store.recordConnectorRegistration({ ownerDid: org, provider: 'anthropic', sealedKeyField: field });
    expect(await orgRows()).toEqual([expect.objectContaining({
      id: loaded.id, ownerDid: org, provider: 'anthropic', slot: 'primary', sealedKeyField: field, status: 'active',
    })]);
    await store.revokeConnectorRegistration(org, 'anthropic');
    expect(await orgRows()).toEqual([expect.objectContaining({ id: loaded.id, status: 'revoked' })]);
    expect((await orgRequest()).status).toBe(404);
  });

  it('uses the same holder/vendor row for Warp registry projection and revocation', async () => {
    await asOrg();
    const loaded = await orgRequest('POST', 'warp', orgKey());
    const [orgHeld] = await orgRows();
    const store = await vi.importActual<typeof import('../connector-registry-store')>('../connector-registry-store');
    await store.recordConnectorRegistration({ ownerDid: org, provider: 'warp', sealedKeyField: 'ordinary:fixture' });
    await store.revokeConnectorRegistration(org, 'warp');
    expect(loaded.status).toBe(201);
    expect(await database.select().from(connectors).where(eq(connectors.id, orgHeld.id))).toEqual([
      expect.objectContaining({ id: orgHeld.id, ownerDid: org, provider: 'warp', status: 'revoked' }),
    ]);
    expect((await orgRequest('GET', 'warp')).status).toBe(404);
    expect(await orgRows()).toHaveLength(1);
  });
  it('hides unconfigured slots and refuses removed slots without changing their history', async () => {
    await asOrg();
    expect((await orgRequest('DELETE')).body).toEqual({ revoked: true });
    await database.insert(connectors).values({
      id: `empty_org_${sequence}`, ownerDid: org, provider: 'anthropic', slot: 'primary',
      channel: 'anthropic', connectorDid: h.nodeDid,
    });
    expect((await call(ORG_LIST)).body).toEqual({ connections: [] });
    expect((await orgRequest()).status).toBe(404);
    await database.update(connectors).set({ status: 'removed' }).where(eq(connectors.ownerDid, org));
    const before = await permanentState();
    expect((await orgRequest('POST', 'anthropic', orgKey())).status).toBe(409);
    expect(await permanentState()).toBe(before);
  });
  it.each(['anthropic', 'warp', 'gemini'])('loads %s under the org DID and returns metadata only on load/get/list', async provider => {
    await asOrg();
    const input = orgKey();
    const loaded = await orgRequest('POST', provider, input);
    expect(loaded.status).toBe(201);
    expect(loaded.body).toEqual({ provider, connectionId: expect.any(String), slot: 'primary', purpose: 'inference',
      loadedByDid: member, loadedAt: expect.any(String), status: 'loaded' });
    const [row] = await orgRows();
    expect(row).toMatchObject({
      ownerDid: org, provider,
      slot: 'primary', loadedByDid: member,
    });
    const [grant] = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.field, row.sealedKeyField!));
    expect(grant.subject).toBe(org);
    expect(grant).toMatchObject({ grantedTo: h.nodeDid, status: 'active' });
    const entry = await vaultService.get(row.sealedKeyField!);
    expect(entry?.custodyScheme).toBe('delegation-grant');
    const read = vi.spyOn(vaultService, 'get');
    try {
      expect((await orgRequest('GET', provider)).body).toEqual(loaded.body);
      expect((await call(ORG_LIST)).body).toEqual({ connections: [loaded.body] });
      expect(read).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
    expect(loaded.headers.get('cache-control')).toBe('no-store');
    expect(requireAuth).toHaveBeenCalledWith(expect.anything(), { sessionOnly: true, service: 'connections' });
    expect(await fetchGrantSecret({ grantId: grant.id, granteeDid: h.nodeDid })).toEqual({ status: 'not_grantee' });
    expect(await fetchGrantSecret({ grantId: grant.id, granteeDid: member })).toEqual({ status: 'not_grantee' });
    await expect(loadAndUnseal(row.sealedKeyField!)).rejects.toThrow();
    await expect(loadAndUnsealByGrantee(row.sealedKeyField!, h.nodeDid)).rejects.toThrow();
    expect((await listRenewableGrants({ nodeDid: h.nodeDid })).some(item => item.field === row.sealedKeyField)).toBe(false);
    const [event] = await database.select().from(attestations).where(eq(attestations.subjectDid, org));
    expect(event).toMatchObject({ type: 'connector.org-held', attestationStatus: null });
    expect(event.payload).toEqual({ actorDid: member, orgDid: org, provider, action: 'loaded' });
    expect(crypto.verifySync(event.signature, canonicalize({
      subject_did: org, type: event.type, context_id: event.contextId, context_type: event.contextType,
      payload: event.payload, issued_at: event.issuedAt.getTime(),
    }), keys.publicKey)).toBe(true);
  });
  it('refuses occupied slots without custody writes; revoke then reload retains history and the connection id', async () => {
    await asOrg('owner');
    await orgRequest('POST', 'warp', orgKey());
    const [old] = await orgRows();
    const before = await permanentState();
    const replacement = await orgRequest('POST', 'warp', orgKey());
    expect(replacement.status).toBe(409);
    expect(await permanentState()).toBe(before);
    expect((await orgRequest('DELETE', 'warp')).status).toBe(200);
    expect((await orgRequest('POST', 'warp', orgKey())).status).toBe(201);
    const [current] = await orgRows();
    expect(current.sealedKeyField).not.toBe(old.sealedKeyField);
    expect((await vaultService.getHistory(old.sealedKeyField!))[0].deleted).toBe(true);
    const [retired] = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.field, old.sealedKeyField!));
    expect(retired).toMatchObject({ status: 'revoked', wrappedKey: '', wrappedNonce: '' });
    expect((await orgRequest('DELETE', 'warp')).body).toEqual({ revoked: true });
    expect((await orgRequest('GET', 'warp')).status).toBe(404);
    expect((await call(ORG_LIST)).body).toEqual({ connections: [] });
    expect(await orgRows()).toHaveLength(1);
    expect((await orgRows())[0].status).toBe('revoked');
    expect((await vaultService.getHistory(current.sealedKeyField!))[0].deleted).toBe(true);
    const events = await database.select().from(attestations).where(eq(attestations.subjectDid, org));
    expect(events).toHaveLength(4);
    expect(events.map(event => event.payload)).toEqual(expect.arrayContaining(['loaded', 'revoked'].map(action => ({
      actorDid: member, orgDid: org, provider: 'warp', action,
    }))));
    const grants = await database.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.subject, org));
    expect(grants).toHaveLength(2);
    expect(grants.every(grant => grant.status === 'revoked' && grant.wrappedKey === '')).toBe(true);
    expect((await orgRequest('DELETE', 'warp')).status).toBe(200);
    expect(await database.select().from(attestations).where(eq(attestations.subjectDid, org))).toHaveLength(4);
    expect((await orgRequest('POST', 'warp', orgKey())).status).toBe(201);
  });
  it.each(['member', 'maintainer', 'agent', 'removed', 'restricted', 'suspended-org', 'suspended-actor', 'foreign-org',
    'missing-org', 'personal', 'delegated', 'agent-session', 'agent-in-db', 'no-act-as', 'session-member', 'unauthenticated'])(
    'refuses %s for load, read, list and removal without mutation', async boundary => {
      await asOrg();
      await orgRequest('POST', 'anthropic', orgKey());
      // The session keeps its stale admin role for live-DB boundary tests.
      await changeOrgBoundary(boundary);
      const before = await permanentState();
      const status = boundary === 'unauthenticated' ? 401 : 403;
      for (const method of ['POST', 'GET', 'DELETE']) {
        expect((await orgRequest(method, 'anthropic', method === 'POST' ? orgKey() : undefined)).status).toBe(status);
      }
      expect((await call(ORG_LIST)).status).toBe(status);
      expect(await permanentState()).toBe(before);
    });
  it.each([null, [], {}, { secret: '' }, { secret: 123 }, { secret: 'a\nb' }, { secret: 'a b' },
    { secret: 'x'.repeat(4097) }, { secret: 'fixture', ownerDid: 'did:imajin:override' },
    { secret: 'fixture', orgContextDid: 'did:imajin:override' }])('rejects invalid write shape %# without echo', async input => {
    await asOrg();
    const before = await permanentState();
    expect((await orgRequest('POST', 'anthropic', input)).status).toBe(400);
    expect(await permanentState()).toBe(before);
  });
  it('rejects unknown/OAuth providers, credential-bearing metadata, malformed/absent/oversized bodies, and Tier 1', async () => {
    await asOrg();
    const before = await permanentState();
    for (const provider of ['unknown', 'google', '__proto__']) expect((await orgRequest('POST', provider, orgKey())).status).toBe(400);
    expect((await orgRequest('POST', 'anthropic', { secret: org })).status).toBe(400);
    expect((await orgRequest('POST', 'anthropic', undefined, '{bad')).status).toBe(400);
    expect((await orgRequest('POST', 'anthropic')).status).toBe(400);
    expect((await orgRequest('POST', 'anthropic', { secret: 'x'.repeat(17000) })).status).toBe(413);
    vi.stubEnv('VAULT_OWNER_X_PUB', 'fake-public'); vi.stubEnv('VAULT_OWNER_ED_PUB', 'fake-public');
    expect((await orgRequest('POST', 'anthropic', orgKey())).status).toBe(409);
    expect(await permanentState()).toBe(before);
    for (const handler of [ORG_OPTIONS, ORG_PROVIDER_OPTIONS]) {
      expect((await handler(new NextRequest('https://kernel.test', { method: 'OPTIONS' }))).status).toBe(204);
    }
  });
  it('fails closed on storage and signing failures, without leaking errors or losing prior working custody', async () => {
    await asOrg();
    await orgRequest('POST', 'anthropic', orgKey());
    const before = await permanentState();
    h.saveError = true;
    expect((await orgRequest('POST', 'anthropic', orgKey())).status).toBe(409);
    expect((await orgRequest('POST', 'warp', orgKey())).status).toBe(503);
    expect((await orgRequest('DELETE')).status).toBe(503);
    expect(await permanentState()).toBe(before);
    h.saveError = false;
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    expect((await orgRequest('POST', 'warp', orgKey())).status).toBe(503);
    expect(await permanentState()).toBe(before);
  });
  it('does not change personal connection ownership or resolution alongside an org-held key', async () => {
    const personal = await connect();
    const before = await database.select().from(connectors).where(eq(connectors.ownerDid, member));
    await asOrg();
    await orgRequest('POST', 'anthropic', orgKey());
    expect(await database.select().from(connectors).where(eq(connectors.ownerDid, member))).toEqual(before);
    h.identity = { id: member, scope: 'actor', subtype: 'human' };
    expect((await call(GET)).body).toEqual(personal.body);
    expect((await call(RPC, 'POST', rpcCall())).status).toBe(200);
    expect(h.fetch.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${h.secrets[0]}`);
  });
});
