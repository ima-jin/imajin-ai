import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Identity } from '@imajin/auth';
import type { VaultFile } from '@imajin/vault-core';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const h = vi.hoisted(() => ({
  db: null as unknown,
  identity: { id: 'did:imajin:human', scope: 'actor', subtype: 'human' } as Identity,
  vault: { version: 1, entries: [] } as VaultFile,
  log: vi.fn(), emit: vi.fn().mockResolvedValue(undefined), publish: vi.fn().mockResolvedValue(undefined),
  saveError: null as Error | null,
  zoneOwner: 'did:imajin:organization',
}));
vi.mock('@/src/lib/domains/service', async () => ({
  ...await import('@/src/lib/domains/normalize'),
  resolveVerifiedDomain: vi.fn(async (domain: string) => domain === 'example.com' && h.zoneOwner
    ? { domain, zoneOwner: h.zoneOwner, status: 'verified' } : null),
  listDomains: vi.fn(async (ownerDid: string) => ownerDid === h.zoneOwner
    ? [{ domain: 'example.com', zoneOwner: ownerDid, status: 'verified' }] : []),
}));
vi.mock('@/src/lib/auth/attest-delegation', () => ({
  validateAttestDelegationCapabilities: vi.fn(async (requested: string[]) => ({ valid: [], invalid: requested })),
}));
vi.mock('@/src/db', async () => {
  const auth = await import('@/src/db/schemas/auth');
  const vault = await import('@/src/db/schemas/vault');
  const approvals = await import('@/src/db/schemas/operator-approvals');
  const { forwardingDb } = await import('@/src/lib/notify/__tests__/pglite-connector-inbox-harness');
  return { ...auth, ...vault, ...approvals, ...await import('@/src/db/schemas/registry'), db: forwardingDb(() => h.db) };
});
vi.mock('@imajin/auth', async importOriginal => ({
  ...await importOriginal<typeof import('@imajin/auth')>(),
  requireAuth: vi.fn(async () => ({ identity: h.identity })), emitAttestation: h.emit,
}));
vi.mock('@imajin/bus', () => ({ publish: h.publish }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: vi.fn().mockResolvedValue('did:imajin:node') }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ debug: h.log, info: h.log, warn: h.log, error: h.log }) }));
vi.mock('@/src/lib/notify/web-push', () => ({ pushWebNotificationToOperator: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/src/lib/notify/operator-approvals', async importOriginal => ({
  ...await importOriginal<typeof import('@/src/lib/notify/operator-approvals')>(),
  getOperatorDid: vi.fn().mockResolvedValue('did:imajin:human'),
}));
vi.mock('../vault-repository', () => ({
  getVaultRepository: () => ({
    load: async () => structuredClone(h.vault),
    save: async (vault: VaultFile) => {
      if (h.saveError) throw h.saveError;
      h.vault = structuredClone(vault);
    },
  }),
}));

import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { identities, identityMembers, delegationGrants, delegationGrantCapabilities, delegationGrantEvents, attestations, agentProvisions } from '@/src/db/schemas/auth';
import { internalSecretProvisions, vaultDelegationGrants, vaultOwnerEnvelopes } from '@/src/db/schemas/vault';
import { operatorApprovals } from '@/src/db/schemas/operator-approvals';
import { NextRequest } from 'next/server';
import { GET, POST, DELETE } from '@/app/api/vault/import/route';
import { GET as listRoute } from '@/app/api/vault/delegation/grants/route';
import { POST as fetchRoute } from '@/app/api/vault/delegation/grants/[grantId]/fetch/route';
import { POST as ackRoute } from '@/app/api/vault/delegation/grants/[grantId]/ack/route';
import { canonicalize, crypto, generateKeypair, loadFromVault, requireAuth } from '@imajin/auth';
import { decideOperatorApproval, recordApprovalRequested } from '@/src/lib/notify/operator-approvals-service';
import { executeVaultApproval } from '../approvals-execution';
import { executeImportApproval, importedKeyField, listImportedKeyCards, validateImportBody } from '../import';
import { importFingerprint, stageImport, purgeImportedStaging } from '../import-staging';
import { listImportOwners, canExecuteImport } from '../import-authority';
import { getNodeSigningIdentity, _resetSealingCache } from '../sealing';
import { fetchGrantSecret, listGrantsForGrantee, vaultService, sealAndGrantStaticSecret } from '../index';
import { prepareInstanceEvent } from '@/src/lib/auth/instance-event-signing';
import { approveBoxClaim, exchangeBoxClaim, issueBoxClaim, revokeBoxClaim } from '@/src/lib/auth/box-claims';
import { boxClaimContent, boxRecipientContent, boxClaimRevokeContent } from '@/src/lib/auth/box-claim-contract';
import { didFromPublicKey } from '@/src/lib/auth/crypto';
import { deriveXKeypairFromEd25519 } from '@imajin/vault-core';
import { introspectGrant, issueGrant, revokeGrant, revokeGrantCapability } from '@/src/lib/auth/grants';
import { cloudflarePurpose, cloudflareZoneDid } from '@/src/lib/cloudflare/contract';
import {
  createDeliveryRequest, HEADER, openDeliveryResponse, PURPOSE, REPOSITORY, signingKey,
} from '../../../../../../deploy/infer-passthrough/deployment-read-protocol.mjs';

const HUMAN = 'did:imajin:human';
const ORG = 'did:imajin:organization';
const AGENT = 'did:imajin:agent';
const STRANGER = 'did:imajin:stranger';
const personKeys = generateKeypair();
const agentKeys = generateKeypair();
const nodeKeys = generateKeypair();
const tables = [identities, identityMembers, internalSecretProvisions, vaultDelegationGrants, vaultOwnerEnvelopes, operatorApprovals,
  delegationGrants, delegationGrantCapabilities, delegationGrantEvents, attestations, agentProvisions];
const ZONE = 'a'.repeat(32);
const zoneImport = { domain: 'example.com', zoneId: ZONE, granteeDid: AGENT, capabilities: ['cloudflare:read', 'cloudflare:dns'] };
let client: PGlite;
let db: ReturnType<typeof drizzle>;

/** Real schema columns, defaults needed by these rails, and production uniqueness constraints. */
function createTable(table: PgTable) {
  const config = getTableConfig(table);
  const columns = config.columns.map(column => {
    let defaultSql = '';
    if (column.name === 'created_at' || column.name === 'updated_at') defaultSql = ' DEFAULT now()';
    else if (typeof column.default === 'string') defaultSql = ` DEFAULT '${column.default}'`;
    else if (typeof column.default === 'boolean') defaultSql = ` DEFAULT ${column.default}`;
    else if (Array.isArray(column.default)) defaultSql = ` DEFAULT '[]'::jsonb`;
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${defaultSql}`;
  });
  return `CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(',')})`;
}

beforeAll(async () => {
  client = new PGlite();
  await client.waitReady;
  await client.exec('CREATE SCHEMA auth; CREATE SCHEMA kernel; CREATE SCHEMA operator;');
  for (const table of tables) await client.exec(createTable(table));
  await client.exec(`
    CREATE UNIQUE INDEX uniq_vwe ON kernel.vault_owner_envelopes (field,key_id);
    CREATE UNIQUE INDEX uniq_provision ON kernel.internal_secret_provisions (owner_did,purpose);
    CREATE UNIQUE INDEX uniq_vault_delegation_active ON kernel.vault_delegation_grants (subject,granted_to,field,key_id) WHERE status='active';
  `);
  db = drizzle(client);
  h.db = db;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  _resetSealingCache();
  await client.close();
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.stubEnv('AUTH_PRIVATE_KEY', nodeKeys.privateKey);
  _resetSealingCache();
  h.log.mockClear(); h.emit.mockClear(); h.publish.mockClear();
  h.saveError = null;
  h.zoneOwner = ORG;
  h.vault = { version: 1, entries: [] };
  h.identity = { id: HUMAN, scope: 'actor', subtype: 'human', actingAs: ORG };
  for (const table of tables) await db.delete(table);
  await db.insert(identities).values([
    { id: HUMAN, scope: 'actor', subtype: 'human', publicKey: personKeys.publicKey, tier: 'established', name: 'Human' },
    { id: AGENT, scope: 'actor', subtype: 'agent', publicKey: agentKeys.publicKey, tier: 'established', name: 'Agent' },
    { id: ORG, scope: 'business', subtype: 'organization', publicKey: generateKeypair().publicKey, tier: 'established', name: 'Organization' },
  ]);
  await db.insert(identityMembers).values({ identityDid: ORG, memberDid: HUMAN, role: 'admin' });
});

function request(body: unknown, url = 'https://kernel.test/api/vault/import') {
  return new NextRequest(url, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
}
async function propose(secret: string, extra: Record<string, unknown> = {}) {
  const response = await POST(request({ ownerDid: ORG, consumerDid: AGENT, purpose: 'provider-call', secret, ...extra }));
  expect(response.status).toBe(201);
  return await response.json() as { proposalId: string; fingerprint: string; purpose: string; status: string };
}
async function approve(proposalId: string) {
  const [row] = await db.select().from(operatorApprovals).where(eq(operatorApprovals.proposalId, proposalId));
  const decidedAt = new Date().toISOString();
  const sig = crypto.signSync(canonicalize({ contentHash: row.contentHash!, decision: 'approve', decidedAt }), personKeys.privateKey);
  const result = await decideOperatorApproval({
    proposalId, operatorDid: HUMAN, decision: 'approve', decidedAt,
    operatorSignature: { keyId: personKeys.publicKey, alg: 'ed25519', sig },
  });
  if (!result.ok) throw new Error(result.error);
  return result.card;
}
async function imported(secret: string, extra: Record<string, unknown> = {}) {
  const proposal = await propose(secret, extra);
  const card = await approve(proposal.proposalId);
  expect(await executeVaultApproval(card)).toEqual({ ok: true });
  const [grant] = await listGrantsForGrantee({ granteeDid: AGENT, purpose: 'provider-call' });
  return { proposal, card, grant };
}

describe('vault import acceptance — real SQL, signatures, encryption and grants', () => {
  const revoke = (ownerDid: string, field: string) => DELETE(request({ ownerDid, field }));

  async function boxRecipient(consume = true) {
    await db.update(identityMembers).set({ role: 'owner' });
    const instanceId = 'inst_vault_box';
    const genesis = await prepareInstanceEvent({
      eventId: 'iev_box', instanceId, ownerDid: ORG, actorDid: HUMAN, agentDid: AGENT,
      handle: 'box-jin', name: 'Fixture', template: 'example/fixture@main:box',
      target: 'owner-box', harness: 'openclaw', sequence: 0, previousEventId: null,
      at: new Date().toISOString(), context_id: instanceId, context_type: 'agent.instance',
    }, 'created');
    await db.insert(attestations).values(genesis.row);
    const signer = generateKeypair();
    const did = didFromPublicKey(signer.publicKey);
    const delivery = deriveXKeypairFromEd25519(signer.privateKey, 'box-fixture');
    const claim = await issueBoxClaim({ instanceId, boxPublicKey: delivery.publicKey,
      recipient: { did, publicKey: signer.publicKey,
        proof: crypto.signSync(boxRecipientContent(instanceId, delivery.publicKey, did, signer.publicKey), signer.privateKey) } });
    const decidedAt = new Date().toISOString();
    const signed = (contentHash: string) => ({ decidedAt, operatorSignature: { alg: 'ed25519', keyId: personKeys.publicKey,
      sig: crypto.signSync(canonicalize({ contentHash, decision: 'approve', decidedAt }), personKeys.privateKey) } });
    await approveBoxClaim(ORG, HUMAN, instanceId, { code: claim.code, ...signed(boxClaimContent(instanceId, claim.code, ORG)) });
    if (consume) {
      await sealAndGrantStaticSecret(`agent-key:${ORG}:${AGENT}`, agentKeys.privateKey, {
        principalDid: ORG, granteeDid: getNodeSigningIdentity().senderDid, purpose: `agent-instance:${AGENT}`,
      });
      await exchangeBoxClaim({ instanceId, claimId: claim.claimId, exchangeToken: claim.exchangeToken });
    }
    return { did, withdraw: () => revokeBoxClaim(ORG, HUMAN, instanceId,
      { claimId: claim.claimId, ...signed(boxClaimRevokeContent(instanceId, claim.claimId, ORG)) }) };
  }

  it('imports a generic purpose-bound grant for a claimed box under its acting business owner', async () => {
    const box = await boxRecipient();
    const secret = randomBytes(32).toString('hex');
    const proposal = await propose(secret, { consumerDid: box.did, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const card = await approve(proposal.proposalId);
    expect(await executeImportApproval(card)).toEqual({ ok: true });
    h.identity = { id: box.did, scope: 'actor', subtype: 'box' };
    const listed = await listRoute(request({}, 'https://kernel.test/api/vault/delegation/grants?purpose=provider-call'));
    const { grants } = await listed.json();
    expect(grants).toHaveLength(1);
    const result = await fetchRoute(request({}), { params: Promise.resolve({ grantId: grants[0].grantId }) });
    expect(result.status).toBe(200);
    expect(importFingerprint((await result.json()).value)).toBe(importFingerprint(secret));
  });

  it.each(['personal', 'foreign', 'unclaimed', 'revoked'])('refuses %s box imports before staging any submitted value', async mode => {
    const box = await boxRecipient(mode !== 'unclaimed');
    if (mode === 'personal') h.identity = { id: HUMAN, scope: 'actor', subtype: 'human' };
    if (mode === 'foreign') {
      await db.insert(identities).values({ id: STRANGER, scope: 'business', publicKey: generateKeypair().publicKey });
      await db.insert(identityMembers).values({ identityDid: STRANGER, memberDid: HUMAN, role: 'owner' });
      h.identity = { id: HUMAN, scope: 'actor', subtype: 'human', actingAs: STRANGER };
    }
    if (mode === 'revoked') await box.withdraw();
    const before = structuredClone(h.vault);
    const result = await POST(request({ ownerDid: mode === 'foreign' ? STRANGER : ORG,
      consumerDid: box.did, purpose: 'box-fixture', secret: randomBytes(32).toString('hex') }));
    expect(result.status).toBe(403);
    expect(h.vault).toEqual(before);
  });

  it('rechecks a box claim at approval execution, not just when the import was proposed', async () => {
    const box = await boxRecipient();
    const proposal = await propose(randomBytes(32).toString('hex'), { consumerDid: box.did });
    const card = await approve(proposal.proposalId);
    await box.withdraw();
    expect(await executeImportApproval(card)).toMatchObject({ ok: false });
    expect(await db.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.grantedTo, box.did))).toEqual([]);
  });

  it.each([HUMAN, ORG])('destroys %s import, every grant and owner recovery, with a signed attributed record', async ownerDid => {
    h.identity = { id: HUMAN, scope: 'actor', subtype: 'human', ...(ownerDid === ORG ? { actingAs: ORG } : {}) };
    const { grant, proposal } = await imported('FAKE_LIFECYCLE_INPUT_ONLY', { ownerDid });
    const [original] = await db.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.id, grant.grantId));
    // An extra recipient and a non-active historical grant must also lose their wraps.
    await db.insert(vaultDelegationGrants).values([
      { ...original, id: 'vdg_extra', grantedTo: STRANGER },
      { ...original, id: 'vdg_history', status: 'superseded' },
    ]);
    expect((await revoke(ownerDid, grant.field)).status).toBe(200);
    const rows = await db.select().from(vaultDelegationGrants);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'revoked', wrappedKey: '', wrappedNonce: '', revokedAt: expect.any(Date) });
      expect(await fetchGrantSecret({ grantId: row.id, granteeDid: row.grantedTo })).toEqual({ status: 'inactive' });
    }
    const envelopes = await db.select().from(vaultOwnerEnvelopes).where(eq(vaultOwnerEnvelopes.field, grant.field));
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toMatchObject({ wrappedKey: '', wrappedNonce: '' });
    expect(await vaultService.get(grant.field)).toBeUndefined();
    expect((await vaultService.peek(grant.field))?.deleted).toBe(true);
    expect(h.vault.entries.filter(entry => entry.field.startsWith('internal-secret:app-self:staging:'))).toEqual([]);
    const [audit] = await db.select().from(attestations).where(eq(attestations.type, 'vault.key.revoked'));
    expect(audit.payload).toMatchObject({ ownerDid, actorDid: HUMAN, signingDid: HUMAN,
      field: grant.field, fingerprint: proposal.fingerprint, revokedAt: rows[0].revokedAt!.toISOString() });
    expect(crypto.verifySync(audit.signature!, canonicalize({
      subject_did: audit.subjectDid, type: audit.type, context_id: audit.contextId, context_type: audit.contextType,
      payload: audit.payload, issued_at: audit.issuedAt.getTime(),
    }), nodeKeys.publicKey)).toBe(true);
    expect(await listImportedKeyCards([ownerDid])).toEqual([expect.objectContaining({
      status: 'revoked', grantId: expect.any(String),
      timeline: expect.arrayContaining([{ type: 'revoked', at: rows[0].revokedAt!.toISOString() }]),
    })]);
    // Repeat is idempotent and retains proposals, grants, envelopes and one audit.
    expect((await revoke(ownerDid, grant.field)).status).toBe(200);
    expect(await db.select().from(attestations).where(eq(attestations.type, 'vault.key.revoked'))).toHaveLength(1);
    expect(await db.select().from(operatorApprovals)).toHaveLength(1);
    h.identity = { id: AGENT, scope: 'actor', subtype: 'agent' };
    const fetched = await fetchRoute(request({}), { params: Promise.resolve({ grantId: grant.grantId }) });
    expect(fetched.status).toBe(403);
    expect(await fetched.json()).toMatchObject({ code: 'grant_revoked' });
    expect(JSON.stringify([h.vault, h.log.mock.calls, audit])).not.toContain('FAKE_LIFECYCLE_INPUT_ONLY');
  });

  it('requires authentication before processing revocation', async () => {
    vi.mocked(requireAuth).mockResolvedValueOnce({ error: 'Authentication required', status: 401 });
    expect((await revoke(ORG, importedKeyField('missing'))).status).toBe(401);
    expect(await db.select().from(attestations)).toEqual([]);
  });

  it.each([undefined, null, 2, '', 'not-a-reference', '../other', '00000000-0000-0000-0000-000000000000'])(
    'refuses invalid staging references without purging vault history: %s', async ref => {
      const before = structuredClone(h.vault);
      await expect(purgeImportedStaging(ref)).rejects.toThrow('Import staging unavailable');
      expect(h.vault).toEqual(before);
    },
  );

  it('refuses unsupported external custody before changing any lifecycle state', async () => {
    const { grant } = await imported('FAKE_CUSTODY_INPUT_ONLY');
    vi.stubEnv('VAULT_OWNER_X_PUB', 'a'.repeat(64));
    vi.stubEnv('VAULT_OWNER_ED_PUB', 'b'.repeat(64));
    _resetSealingCache();
    try {
      expect((await revoke(ORG, grant.field)).status).toBe(503);
      expect((await db.select().from(vaultDelegationGrants))[0].status).toBe('active');
      expect(await db.select().from(attestations)).toEqual([]);
    } finally {
      vi.stubEnv('VAULT_OWNER_X_PUB', '');
      vi.stubEnv('VAULT_OWNER_ED_PUB', '');
      _resetSealingCache();
    }
  });

  it('destroys an already-withdrawn import rather than confusing grant revoke with destruction', async () => {
    const { grant } = await imported('FAKE_WITHDRAWN_INPUT_ONLY');
    await db.update(vaultDelegationGrants).set({ status: 'revoked', revokedAt: new Date() });
    expect((await revoke(ORG, grant.field)).status).toBe(200);
    expect((await vaultService.peek(grant.field))?.deleted).toBe(true);
    expect((await db.select().from(vaultOwnerEnvelopes))[0].wrappedKey).toBe('');
  });

  it('withdraws Cloudflare operation authority along with the sealed credential', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: true, result: { id: ZONE, name: 'example.com' } })));
    const proposal = await propose('FAKE_ZONE_INPUT_ONLY', { cloudflare: zoneImport });
    expect(await executeImportApproval(await approve(proposal.proposalId))).toEqual({ ok: true });
    expect((await revoke(ORG, importedKeyField(proposal.proposalId))).status).toBe(200);
    expect(await introspectGrant({ agentDid: AGENT, capability: 'cloudflare:dns',
      delegatorDid: ORG, targetDid: cloudflareZoneDid(ZONE) })).toMatchObject({ authorized: false });
    expect(await db.select().from(delegationGrantEvents)).toEqual(expect.arrayContaining([
      expect.objectContaining({ actorDid: HUMAN, event: 'revoked' }),
    ]));
  });

  it.each(['signing', 'persistence'])('rolls back grant erasure and audit on %s failure', async failure => {
    const { grant } = await imported('FAKE_ROLLBACK_INPUT_ONLY');
    if (failure === 'signing') vi.stubEnv('AUTH_PRIVATE_KEY', '');
    else h.saveError = new Error('PRIVATE_PROVIDER_DIAGNOSTIC');
    const response = await revoke(ORG, grant.field);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Import revocation unavailable' });
    expect((await db.select().from(vaultDelegationGrants))[0].status).toBe('active');
    expect((await db.select().from(vaultOwnerEnvelopes))[0].wrappedKey).not.toBe('');
    expect(await db.select().from(attestations).where(eq(attestations.type, 'vault.key.revoked'))).toEqual([]);
    expect((await vaultService.peek(grant.field))?.deleted).not.toBe(true);
  });

  it.each(['removed', 'member', 'restricted', 'agent', 'delegated', 'foreign-owner'])('refuses revoke across the %s boundary', async boundary => {
    const { grant } = await imported('FAKE_BOUNDARY_INPUT_ONLY');
    if (boundary === 'removed') await db.update(identityMembers).set({ removedAt: new Date() });
    if (boundary === 'member') await db.update(identityMembers).set({ role: 'member' });
    if (boundary === 'restricted') await db.update(identityMembers).set({ allowedServices: ['pay'] });
    if (boundary === 'agent') h.identity = { id: AGENT, scope: 'actor', subtype: 'agent' };
    if (boundary === 'delegated') h.identity = { id: HUMAN, scope: 'actor', subtype: 'human', actingFor: HUMAN };
    const response = await revoke(boundary === 'foreign-owner' ? HUMAN : ORG, grant.field);
    expect([403, 404]).toContain(response.status);
    expect((await db.select().from(vaultDelegationGrants))[0].status).toBe('active');
    expect(await db.select().from(attestations).where(eq(attestations.type, 'vault.key.revoked'))).toEqual([]);
  });

  it.each([null, [], {}, { ownerDid: ORG }, { field: 'vault-import:missing' },
    { ownerDid: ORG, field: 'internal-secret:other' }, { ownerDid: ORG, field: 2 },
    { ownerDid: 2, field: importedKeyField('missing') }, { ownerDid: ORG, field: importedKeyField('missing'), actorDid: HUMAN },
  ])('rejects invalid revoke input without any transition: %j', async raw => {
    expect((await DELETE(request(raw))).status).toBe(400);
    expect(await db.select().from(attestations)).toEqual([]);
  });

  it('refuses malformed JSON and unknown imports', async () => {
    expect((await DELETE(new NextRequest('https://kernel.test/api/vault/import', { method: 'DELETE', body: '{' }))).status).toBe(400);
    expect((await revoke(ORG, importedKeyField('missing'))).status).toBe(404);
  });

  async function gatewayImport(ownerDid: string, extra: Record<string, unknown> = {}) {
    const recipientDid = `did:imajin:${agentKeys.publicKey.slice(0, 16)}`;
    vi.stubEnv('INFER_DEPLOY_READ_OWNER_DID', ownerDid);
    vi.stubEnv('INFER_DEPLOY_READ_RECIPIENT_DID', recipientDid);
    vi.stubEnv('INFER_DEPLOY_READ_RECIPIENT_PUBLIC_KEY', agentKeys.publicKey);
    h.emit.mockResolvedValue({ attestationId: 'attestation_fixture' });
    const proposal = await propose('test-credential-not-a-token', {
      ownerDid, consumerDid: recipientDid, purpose: PURPOSE,
      expiresAt: new Date(Date.now() + 120_000).toISOString(), ...extra,
    });
    const card = await approve(proposal.proposalId);
    expect(await executeImportApproval(card)).toEqual({ ok: true });
    const [grant] = await listGrantsForGrantee({ granteeDid: recipientDid, purpose: PURPOSE });
    return { proposal, card, grant, recipientDid };
  }

  async function gatewayFetch(grantId: string, ownerDid: string, recipientDid: string, action: 'fetch' | 'ack' = 'fetch') {
    const path = `/api/vault/delegation/grants/${grantId}/${action}`;
    const [stored] = await db.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.id, grantId));
    const body = action === 'ack' ? JSON.stringify({ outcome: 'used', fetchedAt: stored.lastFetchedAt?.toISOString() }) : '';
    const signed = createDeliveryRequest('POST', path, body, { repository: REPOSITORY, ownerDid, recipientDid }, signingKey(agentKeys.privateKey));
    const request = new NextRequest(`https://kernel.test${path}`, {
      method: 'POST', body: body || undefined, headers: { [HEADER]: signed.header },
    });
    const response = await (action === 'ack' ? ackRoute : fetchRoute)(request, { params: Promise.resolve({ grantId }) });
    const wire = await response.json();
    return { response, wire, value: response.ok ? openDeliveryResponse(wire, signed, nodeKeys.publicKey) : wire };
  }

  it.each([HUMAN, ORG])('delivers personal/org import for %s through the existing signed fetch/ack rail', async ownerDid => {
    h.identity = { id: HUMAN, scope: 'actor', subtype: 'human', ...(ownerDid === ORG ? { actingAs: ORG } : {}) };
    const { grant, recipientDid } = await gatewayImport(ownerDid);
    expect((await GET(new NextRequest('https://kernel.test/api/vault/import'))).status).toBe(200);
    const delivered = await gatewayFetch(grant.grantId, ownerDid, recipientDid);
    expect(delivered.response.status).toBe(200);
    expect(delivered.value).toMatchObject({ value: 'test-credential-not-a-token', purpose: PURPOSE });
    expect(JSON.stringify(delivered.wire)).not.toContain('test-credential-not-a-token');
    expect((await gatewayFetch(grant.grantId, ownerDid, recipientDid, 'ack')).response.status).toBe(200);
    expect((await listImportedKeyCards([ownerDid]))[0].timeline.some(item => item.type === 'fetched' && item.alert)).toBe(false);
    // Retry fetch needs its own newer acknowledgement, not the original timestamp.
    expect((await gatewayFetch(grant.grantId, ownerDid, recipientDid)).response.status).toBe(200);
    expect((await gatewayFetch(grant.grantId, ownerDid, recipientDid, 'ack')).response.status).toBe(200);
    expect((await listImportedKeyCards([ownerDid]))[0].timeline.some(item => item.type === 'fetched' && item.alert)).toBe(false);
    expect(await fetchGrantSecret({ grantId: grant.grantId, granteeDid: recipientDid })).toEqual({ status: 'not_grantee' });
    expect(JSON.stringify([h.vault, h.emit.mock.calls, h.publish.mock.calls, h.log.mock.calls])).not.toContain('test-credential-not-a-token');
  });

  it('rotates explicitly, keeps sealed history and denies the prior authority after rotation', async () => {
    const initial = await gatewayImport(ORG);
    const response = await POST(request({
      ownerDid: ORG, consumerDid: initial.recipientDid, purpose: PURPOSE,
      secret: 'test-credential-not-a-token', expiresAt: new Date(Date.now() + 120_000).toISOString(),
    }));
    expect(response.status).toBe(409);
    const rotated = await gatewayImport(ORG, { replacesField: initial.grant.field });
    expect((await gatewayFetch(initial.grant.grantId, ORG, initial.recipientDid)).response.status).toBe(403);
    expect((await gatewayFetch(rotated.grant.grantId, ORG, rotated.recipientDid)).response.status).toBe(200);
    const history = await db.select().from(vaultDelegationGrants);
    expect(history).toHaveLength(2);
    expect(history.find(row => row.id === initial.grant.grantId)?.status).toBe('revoked');
  });

  it('revalidates deployment policy at approval execution and never stages mismatched authority', async () => {
    const recipientDid = `did:imajin:${agentKeys.publicKey.slice(0, 16)}`;
    vi.stubEnv('INFER_DEPLOY_READ_OWNER_DID', ORG);
    vi.stubEnv('INFER_DEPLOY_READ_RECIPIENT_DID', recipientDid);
    vi.stubEnv('INFER_DEPLOY_READ_RECIPIENT_PUBLIC_KEY', agentKeys.publicKey);
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    for (const extra of [
      { ownerDid: STRANGER }, { consumerDid: STRANGER },
      { deploymentRead: { repository: 'ima-jin/other', recipientDid } },
      { expiresAt: null }, { purpose: 'other-purpose', deploymentRead: { repository: REPOSITORY, recipientDid } },
    ]) {
      const response = await POST(request({ ownerDid: ORG, consumerDid: recipientDid, purpose: PURPOSE,
        expiresAt, secret: 'test-credential-not-a-token', ...extra }));
      expect([400, 403]).toContain(response.status);
    }
    expect(await db.select().from(operatorApprovals)).toEqual([]);
    const proposal = await propose('test-credential-not-a-token', {
      ownerDid: ORG, consumerDid: recipientDid, purpose: PURPOSE, expiresAt,
    });
    const card = await approve(proposal.proposalId);
    vi.stubEnv('INFER_DEPLOY_READ_OWNER_DID', HUMAN);
    expect(await executeImportApproval(card)).toMatchObject({ ok: false });
    expect(await db.select().from(vaultDelegationGrants)).toEqual([]);
  });

  it('keeps immutable deployment imports off generic plaintext fetch even if the purpose label changes', async () => {
    const { grant, recipientDid } = await gatewayImport(ORG);
    await db.update(vaultDelegationGrants).set({ purpose: 'other-purpose' }).where(eq(vaultDelegationGrants.id, grant.grantId));
    h.identity = { id: recipientDid, scope: 'actor', subtype: 'agent' };
    expect(await fetchGrantSecret({ grantId: grant.grantId, granteeDid: recipientDid })).toEqual({ status: 'not_grantee' });
    expect((await fetchRoute(request({}, `https://kernel.test/api/vault/delegation/grants/${grant.grantId}/fetch`),
      { params: Promise.resolve({ grantId: grant.grantId }) })).status).toBe(403);
  });
  it('Cloudflare import forces node custody and issues only zone-scoped revocable operations', async () => {
    const secret = randomBytes(32).toString('hex');
    const upstream = vi.fn().mockResolvedValue(Response.json({ success: true, result: { id: ZONE, name: 'example.com' } }));
    vi.stubGlobal('fetch', upstream);
    const proposal = await propose(secret, { cloudflare: zoneImport });
    expect(upstream).not.toHaveBeenCalled();
    const card = await approve(proposal.proposalId);
    expect(card.detail).toMatchObject({
      consumerDid: getNodeSigningIdentity().senderDid, purpose: cloudflarePurpose(ZONE), cloudflare: zoneImport,
    });
    expect(await executeImportApproval(card)).toEqual({ ok: true });
    expect(upstream).toHaveBeenCalledWith(`https://api.cloudflare.com/client/v4/zones/${ZONE}`,
      expect.objectContaining({ redirect: 'error', headers: { Authorization: `Bearer ${secret}` } }));
    const [rawGrant] = await db.select().from(vaultDelegationGrants);
    expect(rawGrant.grantedTo).toBe(getNodeSigningIdentity().senderDid);
    expect(await fetchGrantSecret({ grantId: rawGrant.id, granteeDid: AGENT })).toEqual({ status: 'not_grantee' });
    h.identity = { id: AGENT, scope: 'actor', subtype: 'agent' };
    expect((await fetchRoute(new NextRequest('https://kernel.test/fetch', { method: 'POST' }),
      { params: Promise.resolve({ grantId: rawGrant.id }) })).status).toBe(403);
    expect(await introspectGrant({ agentDid: AGENT, capability: 'cloudflare:dns', delegatorDid: ORG, targetDid: cloudflareZoneDid(ZONE) }))
      .toMatchObject({ authorized: true });
    expect(await introspectGrant({ agentDid: AGENT, capability: 'cloudflare:dns', delegatorDid: ORG, targetDid: cloudflareZoneDid('b'.repeat(32)) }))
      .toMatchObject({ authorized: false });
    const [grant] = await db.select().from(delegationGrants);
    expect(await db.select().from(delegationGrantEvents)).toEqual([
      expect.objectContaining({ grantId: grant.id, actorDid: HUMAN, event: 'issued' }),
    ]);
    expect(await revokeGrantCapability({ grantId: grant.id, capability: 'cloudflare:dns', requestedBy: HUMAN })).toEqual({ revoked: true });
    expect(await introspectGrant({ agentDid: AGENT, capability: 'cloudflare:dns', delegatorDid: ORG, targetDid: cloudflareZoneDid(ZONE) }))
      .toMatchObject({ authorized: false });
    expect(await revokeGrant({ grantId: grant.id, requestedBy: HUMAN })).toEqual({ revoked: true });
    expect(await introspectGrant({ agentDid: AGENT, capability: 'cloudflare:read', delegatorDid: ORG, targetDid: cloudflareZoneDid(ZONE) }))
      .toMatchObject({ authorized: false });
    expect(JSON.stringify([h.vault, h.emit.mock.calls, h.publish.mock.calls, h.log.mock.calls, await listImportedKeyCards([ORG])])).not.toContain(secret);
  });

  it('revalidates exact verified zone ownership before staging and again before approved token use', async () => {
    const secret = randomBytes(32).toString('hex');
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    h.zoneOwner = STRANGER;
    expect((await POST(request({ ownerDid: ORG, secret, cloudflare: zoneImport }))).status).toBe(403);
    h.zoneOwner = ORG;
    const proposal = await propose(secret, { cloudflare: zoneImport });
    const card = await approve(proposal.proposalId);
    h.zoneOwner = STRANGER;
    expect(await executeImportApproval(card)).toMatchObject({ ok: false });
    expect(upstream).not.toHaveBeenCalled();
    expect(await db.select().from(delegationGrants)).toEqual([]);
    expect(await db.select().from(vaultDelegationGrants)).toEqual([]);
  });

  it.each(['mismatch', 'provider', 'network', 'json'])('sanitizes Cloudflare %s failures and never commits authority', async failure => {
    const secret = randomBytes(32).toString('hex');
    const upstream = vi.fn();
    if (failure === 'network') upstream.mockRejectedValue(new Error(secret));
    else if (failure === 'json') upstream.mockResolvedValue({ ok: true, json: () => { throw new Error(secret); } });
    else upstream.mockResolvedValue(Response.json({
      success: failure !== 'provider', result: { id: ZONE, name: 'other.example.com' }, errors: [{ message: secret }],
    }));
    vi.stubGlobal('fetch', upstream);
    const proposal = await propose(secret, { cloudflare: zoneImport });
    const card = await approve(proposal.proposalId);
    const result = await executeImportApproval(card);
    expect(result.ok).toBe(false);
    expect(await db.select().from(delegationGrants)).toEqual([]);
    expect(await db.select().from(vaultDelegationGrants)).toEqual([]);
    expect(JSON.stringify([result, h.log.mock.calls])).not.toContain(secret);
  });

  it('accepts any valid grantee DID and rolls back scoped grants when ciphertext persistence fails', async () => {
    const secret = randomBytes(32).toString('hex');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: true, result: { id: ZONE, name: 'example.com' } })));
    const proposal = await propose(secret, { cloudflare: { ...zoneImport, granteeDid: 'did:web:external.example' } });
    const card = await approve(proposal.proposalId);
    const setSpy = vi.spyOn(vaultService, 'set').mockRejectedValue(new Error(secret));
    expect(await executeImportApproval(card)).toMatchObject({ ok: false });
    expect(await db.select().from(delegationGrants)).toEqual([]);
    expect(await db.select().from(delegationGrantCapabilities)).toEqual([]);
    expect(await db.select().from(vaultDelegationGrants)).toEqual([]);
    setSpy.mockRestore();
  });

  it('supports non-agent and owner grantees; rotation revokes prior operation authority', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, result: { id: ZONE, name: 'example.com' } })));
    const first = await propose(randomBytes(32).toString('hex'), { cloudflare: { ...zoneImport, granteeDid: 'did:web:external.example' } });
    expect(await executeImportApproval(await approve(first.proposalId))).toEqual({ ok: true });
    expect(await introspectGrant({ agentDid: 'did:web:external.example', capability: 'cloudflare:dns', delegatorDid: ORG, targetDid: cloudflareZoneDid(ZONE) }))
      .toMatchObject({ authorized: true });
    const next = await propose(randomBytes(32).toString('hex'), {
      cloudflare: { ...zoneImport, granteeDid: ORG }, replacesField: importedKeyField(first.proposalId),
    });
    const outcome = await executeImportApproval(await approve(next.proposalId));
    expect({ outcome, errors: h.log.mock.calls.filter(call => call[1] === 'Vault import execution unavailable') }).toEqual({ outcome: { ok: true }, errors: [] });
    expect(await introspectGrant({ agentDid: 'did:web:external.example', capability: 'cloudflare:dns', delegatorDid: ORG, targetDid: cloudflareZoneDid(ZONE) }))
      .toMatchObject({ authorized: false });
    expect(await introspectGrant({ agentDid: ORG, capability: 'cloudflare:dns', delegatorDid: ORG, targetDid: cloudflareZoneDid(ZONE) }))
      .toMatchObject({ authorized: true });
  });

  it('removed group admins cannot revoke a group grant, and membership is never operation authority', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: true, result: { id: ZONE, name: 'example.com' } })));
    const proposal = await propose(randomBytes(32).toString('hex'), { cloudflare: zoneImport });
    expect(await executeImportApproval(await approve(proposal.proposalId))).toEqual({ ok: true });
    expect(await introspectGrant({ agentDid: HUMAN, capability: 'cloudflare:dns', delegatorDid: ORG, targetDid: cloudflareZoneDid(ZONE) }))
      .toMatchObject({ authorized: false });
    const [grant] = await db.select().from(delegationGrants);
    await db.update(identityMembers).set({ removedAt: new Date() });
    expect(await revokeGrant({ grantId: grant.id, requestedBy: HUMAN })).toMatchObject({ status: 403 });
  });

  it('preserves generic group grant management and checks the current service scope for each lane', async () => {
    const generic = await issueGrant({ delegatorDid: ORG, agentDid: AGENT, capabilities: ['messages:read'], audience: { type: 'all' } });
    const scoped = await issueGrant({ delegatorDid: ORG, agentDid: AGENT, capabilities: ['cloudflare:dns'],
      audience: { type: 'dids', values: [cloudflareZoneDid(ZONE)] } });
    if ('error' in generic || 'error' in scoped) throw new Error('Expected valid grants');
    await db.update(identityMembers).set({ allowedServices: ['vault'] });
    expect(await revokeGrant({ grantId: generic.grant.grantId, requestedBy: HUMAN })).toMatchObject({ status: 403 });
    await db.update(identityMembers).set({ allowedServices: ['auth'] });
    expect(await revokeGrant({ grantId: generic.grant.grantId, requestedBy: HUMAN })).toEqual({ revoked: true });
    expect(await revokeGrant({ grantId: scoped.grant.grantId, requestedBy: HUMAN })).toMatchObject({ status: 403 });
    await db.update(identityMembers).set({ allowedServices: ['vault'] });
    expect(await revokeGrant({ grantId: scoped.grant.grantId, requestedBy: HUMAN })).toEqual({ revoked: true });
  });

  it('rejects malformed Cloudflare contracts and reserved-purpose generic bypass', () => {
    const raw = { ownerDid: ORG, secret: 'FAKE_TEST_TOKEN', cloudflare: zoneImport };
    expect(validateImportBody(raw)).toBe(true);
    for (const patch of [
      { zoneId: 'A'.repeat(32) }, { zoneId: '../zones' }, { domain: 'Example.com' }, { domain: 'example.com.' },
      { domain: 'https://example.com' }, { capabilities: [] }, { capabilities: ['cloudflare:admin'] },
      { capabilities: ['cloudflare:dns', 'cloudflare:dns'] }, { granteeDid: '*' }, { extra: 'secret' },
    ]) expect(validateImportBody({ ...raw, cloudflare: { ...zoneImport, ...patch } })).toBe(false);
    expect(validateImportBody({ ownerDid: ORG, secret: 'FAKE_TEST_TOKEN', consumerDid: AGENT, purpose: cloudflarePurpose(ZONE) })).toBe(false);
  });

  it('does not use a token from a withdrawn or unsigned Cloudflare proposal', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const proposal = await propose(randomBytes(32).toString('hex'), { cloudflare: zoneImport });
    const card = await approve(proposal.proposalId);
    expect(await executeImportApproval({ ...card, decision: null })).toMatchObject({ ok: false });
    await db.update(operatorApprovals).set({ status: 'withdrawn' }).where(eq(operatorApprovals.proposalId, card.proposalId));
    expect(await executeImportApproval(card)).toMatchObject({ ok: false });
    expect(upstream).not.toHaveBeenCalled();
  });
  it('can stage metadata-bound operator input with current organization authority', async () => {
    expect(await canExecuteImport(HUMAN, ORG)).toBe(true);
    const value = randomBytes(20).toString('hex');
    await stageImport('staging_probe', HUMAN, {
      ownerDid: ORG, consumerDid: AGENT, purpose: 'probe', fingerprint: importFingerprint(value),
      label: null, expiresAt: null, replacesField: null,
    }, value);
    await recordApprovalRequested({
      proposalId: 'proposal_probe', operatorDid: HUMAN, source: 'vault', kind: 'vault:import', summary: 'Import',
      keysTouched: [], detail: null, contentHash: null, notificationId: null, signerDid: HUMAN,
    });
  });
  it('stages without any grant, never persists plaintext outside encrypted vault bytes or returns/logs it', async () => {
    const secret = randomBytes(48).toString('base64');
    const result = await propose(secret, { label: 'Provider', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    expect(Object.keys(result).sort()).toEqual(['fingerprint', 'proposalId', 'purpose', 'status']);
    expect(result.fingerprint).toBe(importFingerprint(secret));
    expect(await listGrantsForGrantee({ granteeDid: AGENT })).toEqual([]);
    const [row] = await db.select().from(operatorApprovals);
    expect(row.operatorDid).toBe(HUMAN); // never re-addressed to the node or the org
    expect(row.detail).toMatchObject({ ownerDid: ORG, consumerDid: AGENT, label: 'Provider', fingerprint: result.fingerprint });
    expect(JSON.stringify([result, row, h.vault, h.log.mock.calls, await db.select().from(internalSecretProvisions)])).not.toContain(secret);
    expect(h.vault.entries[0].version).toBe(1);
    expect(await GET(new NextRequest('https://kernel.test/api/vault/import')).then(r => r.json())).toMatchObject({
      ownerDid: ORG, owners: [{ did: HUMAN, name: 'Human' }, { did: ORG, name: 'Organization' }], cards: [],
    });
  });

  it('imports in an organization, discovers by purpose, fetches via current HTTP routes and boots with SDK deferred ack', async () => {
    const secret = randomBytes(48).toString('base64');
    const { grant } = await imported(secret);
    expect(grant).toMatchObject({ subject: ORG, purpose: 'provider-call', oneTime: false, status: 'active' });
    h.identity = { id: AGENT, scope: 'actor', subtype: 'agent' };
    const discovery = await listRoute(new Request('https://kernel.test/api/vault/delegation/grants?purpose=provider-call'));
    expect(await discovery.json()).toMatchObject({ grants: [{ grantId: grant.grantId, subject: ORG }] });
    const challenge = randomBytes(32).toString('hex');
    const token = randomBytes(32).toString('hex');
    const fetchStub = vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/challenge') return Response.json({ challengeId: 'test-challenge', challenge });
      if (parsed.pathname === '/api/authenticate') {
        const body = JSON.parse(init!.body as string);
        expect(crypto.verifySync(body.signature, challenge, agentKeys.publicKey)).toBe(true);
        return Response.json({ token });
      }
      const req = new NextRequest(url, init);
      if (parsed.pathname.endsWith('/fetch')) return fetchRoute(req, { params: Promise.resolve({ grantId: grant.grantId }) });
      if (parsed.pathname.endsWith('/ack')) return ackRoute(req, { params: Promise.resolve({ grantId: grant.grantId }) });
      return listRoute(req);
    });
    vi.stubGlobal('fetch', fetchStub);
    const boot = await loadFromVault({
      authServiceUrl: 'https://kernel.test', identity: { did: AGENT, privateKey: agentKeys.privateKey },
      purpose: 'provider-call', resolveGrantByPurpose: 'provider-call', keys: [{ key: 'provider', onMissing: 'fail' }],
    });
    expect(boot.values.provider).toBe(secret);
    expect((await listImportedKeyCards([ORG]))[0].timeline).toContainEqual(expect.objectContaining({ type: 'fetched', alert: true }));
    boot.acks.provider.used('provider-call');
    await vi.waitFor(async () => expect((await listImportedKeyCards([ORG]))[0].timeline.some(e => e.type === 'acked')).toBe(true));
    expect(await fetchGrantSecret({ grantId: grant.grantId, granteeDid: STRANGER })).toEqual({ status: 'not_grantee' });
    expect(JSON.stringify([h.vault, h.emit.mock.calls, h.publish.mock.calls, h.log.mock.calls])).not.toContain(secret);
    expect(h.emit).toHaveBeenCalledWith(expect.objectContaining({
      issuer_did: getNodeSigningIdentity().senderDid, subject_did: ORG, type: 'vault.key.imported',
      payload: expect.objectContaining({ fingerprint: importFingerprint(secret), ownerDid: ORG, authorizedBy: expect.objectContaining({ operatorDid: HUMAN }) }),
    }));
  });

  it.each(['member', 'maintainer', 'agent'])('rejects a current %s even with an admin act-as cookie', async role => {
    await db.update(identityMembers).set({ role });
    const response = await POST(request({ ownerDid: ORG, purpose: 'provider-call', consumerDid: AGENT, secret: randomBytes(20).toString('hex') }));
    expect(response.status).toBe(403);
    expect(await db.select().from(operatorApprovals)).toEqual([]);
  });

  it('excludes removed or service-restricted admins, and never returns another owner’s metadata', async () => {
    await db.update(identityMembers).set({ allowedServices: ['pay'] });
    expect(await listImportOwners(HUMAN)).toEqual([{ did: HUMAN, name: 'Human' }]);
    expect((await GET(new NextRequest(`https://kernel.test/api/vault/import?ownerDid=${ORG}`))).status).toBe(403);
    await db.update(identityMembers).set({ allowedServices: null, removedAt: new Date() });
    expect(await listImportOwners(HUMAN)).toHaveLength(1);
    expect(await listImportedKeyCards([STRANGER])).toEqual([]);
  });

  it('rejects unrelated coarse delegation on both GET metadata and POST staging', async () => {
    const original = await imported(randomBytes(20).toString('hex'));
    const existingVault = structuredClone(h.vault);
    const proposalsBefore = await db.select().from(operatorApprovals);
    // requireAuth has accepted this coarse X-Acting-For context, as it does
    // for any unrelated active capability. That is not vault authority.
    h.identity = { id: AGENT, scope: 'actor', subtype: 'agent', actingFor: HUMAN };
    const metadata = await GET(new NextRequest('https://kernel.test/api/vault/import'));
    expect(metadata.status).toBe(403);
    const response = await metadata.json();
    expect(response.code).toBe('AGENT_APPROVAL_REQUIRED');
    expect(response).not.toHaveProperty('owners');
    expect(response).not.toHaveProperty('cards');
    expect(JSON.stringify(response)).not.toContain(original.proposal.fingerprint);
    const secret = randomBytes(20).toString('hex');
    const staged = await POST(request({ ownerDid: ORG, purpose: 'provider-call', consumerDid: AGENT, secret }));
    expect(staged.status).toBe(403);
    expect(await staged.json()).toMatchObject({ code: 'AGENT_APPROVAL_REQUIRED' });
    expect(h.vault).toEqual(existingVault);
    expect(await db.select().from(operatorApprovals)).toEqual(proposalsBefore);
    expect(await db.select().from(internalSecretProvisions)).toEqual([]);
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(secret);
  });

  it('rejects self-delegation overlays, standalone agents and arbitrary node ownership', async () => {
    h.identity = { id: HUMAN, scope: 'actor', subtype: 'human', actingFor: HUMAN };
    expect((await GET(new NextRequest('https://kernel.test/api/vault/import'))).status).toBe(403);
    expect((await POST(request({}))).status).toBe(403);
    h.identity = { id: AGENT, scope: 'actor', subtype: 'agent' };
    expect((await POST(request({}))).status).toBe(403);
    h.identity = { id: getNodeSigningIdentity().senderDid, scope: 'actor', subtype: 'agent' };
    expect((await POST(request({ ownerDid: STRANGER, consumerDid: AGENT, purpose: 'provider-call', secret: randomBytes(20).toString('hex') }))).status).toBe(403);
    expect(await canExecuteImport(AGENT, ORG)).toBe(false);
  });

  it('allows personal ownership and authorized direct-node ownership without arbitrary ownership grants', async () => {
    await imported(randomBytes(20).toString('hex'), { ownerDid: HUMAN });
    h.identity = { id: getNodeSigningIdentity().senderDid, scope: 'actor', subtype: 'agent' };
    await imported(randomBytes(20).toString('hex'), { ownerDid: h.identity.id });
  });

  it('rechecks current authority after proposal approval and refuses unsigned or rejected decisions', async () => {
    const proposal = await propose(randomBytes(20).toString('hex'));
    const card = await approve(proposal.proposalId);
    expect(await executeImportApproval({ ...card, decision: null })).toMatchObject({ ok: false });
    expect(await executeImportApproval({ ...card, status: 'denied' })).toMatchObject({ ok: false });
    await db.update(identityMembers).set({ removedAt: new Date() });
    expect(await executeImportApproval(card)).toMatchObject({ ok: false });
    expect(await listGrantsForGrantee({ granteeDid: AGENT })).toEqual([]);
  });

  it('binds owner, consumer, purpose, label, expiry and fingerprint to the staged bytes', async () => {
    const proposal = await propose(randomBytes(20).toString('hex'));
    const card = await approve(proposal.proposalId);
    for (const patch of [{ ownerDid: HUMAN }, { consumerDid: STRANGER }, { purpose: 'other' }, { label: 'other' }, { expiresAt: new Date(Date.now() + 60_000).toISOString() }, { fingerprint: 'a'.repeat(64) }]) {
      const altered = { ...card, detail: { ...card.detail, ...patch } };
      expect(await executeImportApproval(altered)).toMatchObject({ ok: false });
    }
    expect(await executeImportApproval(card)).toEqual({ ok: true });
    expect(await executeImportApproval(card)).toMatchObject({ ok: false }); // single use, even on executor retry
  });

  it('rotates as one signed transaction, new fetch succeeds and old grant is revoked and erased', async () => {
    const old = await imported(randomBytes(20).toString('hex'));
    const next = randomBytes(20).toString('hex');
    const rotated = await imported(next, { replacesField: old.grant.field });
    expect(rotated.grant.grantId).not.toBe(old.grant.grantId);
    expect(await fetchGrantSecret({ grantId: old.grant.grantId, granteeDid: AGENT })).toEqual({ status: 'inactive' });
    expect(await fetchGrantSecret({ grantId: rotated.grant.grantId, granteeDid: AGENT })).toMatchObject({ status: 'ok', value: next });
    const [oldRow] = await db.select().from(vaultDelegationGrants).where(eq(vaultDelegationGrants.id, old.grant.grantId));
    expect(oldRow.wrappedKey).toBe('');
  });

  it('preserves old value and grant if the new ciphertext cannot persist, and sanitizes provider errors', async () => {
    const oldValue = randomBytes(20).toString('hex');
    const old = await imported(oldValue);
    const newValue = randomBytes(20).toString('hex');
    const proposal = await propose(newValue, { replacesField: old.grant.field });
    const card = await approve(proposal.proposalId);
    const originalSet = vaultService.set.bind(vaultService);
    const setSpy = vi.spyOn(vaultService, 'set').mockImplementation(async entry => {
      if (entry.field === importedKeyField(proposal.proposalId)) throw new Error(newValue);
      return originalSet(entry);
    });
    expect(await executeImportApproval(card)).toMatchObject({ ok: false });
    expect(await fetchGrantSecret({ grantId: old.grant.grantId, granteeDid: AGENT })).toMatchObject({ status: 'ok', value: oldValue });
    expect((await listGrantsForGrantee({ granteeDid: AGENT })).filter(g => g.status === 'active')).toHaveLength(1);
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(newValue);
    expect(h.vault.entries.some(entry => entry.field === importedKeyField(proposal.proposalId))).toBe(false);
    setSpy.mockRestore();
  });

  it('rejects cross-owner and changed-consumer rotation before staging a new credential', async () => {
    const old = await imported(randomBytes(20).toString('hex'));
    for (const extra of [{ ownerDid: HUMAN }, { consumerDid: STRANGER }, { purpose: 'other' }]) {
      const response = await POST(request({ ownerDid: ORG, consumerDid: AGENT, purpose: 'provider-call', secret: randomBytes(20).toString('hex'), replacesField: old.grant.field, ...extra }));
      expect(response.status).toBe(409);
    }
    expect((await listGrantsForGrantee({ granteeDid: AGENT })).filter(g => g.status === 'active')).toHaveLength(1);
  });

  it('denial erases staged material through the existing lifecycle cleanup', async () => {
    const proposal = await propose(randomBytes(20).toString('hex'));
    const result = await decideOperatorApproval({ proposalId: proposal.proposalId, operatorDid: HUMAN, decision: 'reject' });
    expect(result.ok).toBe(true);
    expect(h.vault.entries).toEqual([]);
    expect(await db.select().from(internalSecretProvisions)).toEqual([]);
  });

  it('validates bounded structured input without reflecting malformed bytes', async () => {
    for (const raw of [null, [], {}, { secret: randomBytes(20).toString('hex') }, { ownerDid: ORG, consumerDid: AGENT, purpose: 'p', secret: '', extra: true }]) {
      expect(validateImportBody(raw)).toBe(false);
      expect((await POST(request(raw))).status).toBe(400);
    }
    const value = randomBytes(20).toString('hex');
    expect(validateImportBody({ ownerDid: ORG, consumerDid: AGENT, purpose: 'p', secret: value })).toBe(true);
    const response = await POST(new NextRequest('https://kernel.test/api/vault/import', { method: 'POST', body: value }));
    expect(await response.text()).not.toContain(value);
  });
});
