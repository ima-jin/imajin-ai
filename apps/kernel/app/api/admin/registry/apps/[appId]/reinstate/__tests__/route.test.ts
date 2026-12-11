import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { attestations, identities } from '@/src/db/schemas/auth';
import { operatorApprovals } from '@/src/db/schemas/operator-approvals';
import { canonicalize, crypto, type Identity } from '@imajin/auth';
import { computeApprovalContentHash } from '@/src/lib/notify/operator-approvals';
import { decideOperatorApproval, listApprovalsForOperator } from '@/src/lib/notify/operator-approvals-service';
import { executeAppReinstateApproval } from '@/src/lib/apps/reinstate';
import { POST } from '../route';
import { POST as revoke } from '../../revoke/route';

const mocks = vi.hoisted(() => ({ database: null as unknown, auth: vi.fn(), nodeInfo: vi.fn() }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/registry'),
  ...await import('@/src/db/schemas/auth'),
  ...await import('@/src/db/schemas/operator-approvals'),
  get db() { return mocks.database; },
}));
vi.mock('@imajin/auth', async original => ({ ...await original<typeof import('@imajin/auth')>(), requireAuth: mocks.auth }));
vi.mock('@/src/lib/kernel/node-identity', () => ({
  getNodeSelfInfo: mocks.nodeInfo, getNodeDid: async () => 'did:imajin:fixture-node',
}));
vi.mock('@/src/lib/vault/sealing', () => ({
  getNodeSigningIdentity: () => ({
    privateKeyHex: nodeKeys.privateKey, senderPubkey: nodeKeys.publicKey, senderDid: 'did:imajin:fixture-node',
  }),
}));
vi.mock('@imajin/bus', () => ({ publish: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/src/lib/notify/web-push', () => ({ pushWebNotificationToOperator: vi.fn().mockResolvedValue(undefined) }));
// Other proposal kinds are not part of this integration's storage contract.
vi.mock('@/src/lib/notify/reach-approval-execution', () => ({ commitReachDecision: vi.fn(), ReachDecisionError: class extends Error {} }));
vi.mock('@/src/lib/notify/reach-approval-authority', () => ({ canDecideReach: vi.fn() }));
vi.mock('@/src/lib/notify/session-reset-approval', () => ({ isSessionResetApproval: () => false }));
vi.mock('@/src/lib/notify/operator-approval-bridge', () => ({ verifyApprovalBridge: vi.fn() }));

const APP_ID = 'app_fixture';
const APP_DID = 'did:imajin:fixture-app';
const OPERATOR = 'did:imajin:fixture-operator';
const identity: Identity = { id: OPERATOR, scope: 'actor', subtype: 'human' };
const nodeKeys = crypto.generateKeypair();
const operatorKeys = crypto.generateKeypair();
let client: PGlite;

function propose(appId = APP_ID) {
  return POST(new Request(`https://fixture.invalid/api/admin/registry/apps/${appId}/reinstate`, {
    method: 'POST',
  }) as Parameters<typeof POST>[0], { params: Promise.resolve({ appId }) });
}
async function state() {
  return {
    apps: (await client.query('SELECT * FROM registry.apps')).rows,
    attestations: (await client.query('SELECT * FROM auth.attestations ORDER BY issued_at, id')).rows,
    approvals: (await client.query('SELECT * FROM operator.approvals ORDER BY proposal_id')).rows,
  };
}
async function pending() {
  const response = await propose();
  expect(response.status).toBe(201);
  const { proposalId } = await response.json();
  const [card] = (await listApprovalsForOperator(OPERATOR)).filter(card => card.proposalId === proposalId);
  return card;
}
async function approve(card: Awaited<ReturnType<typeof pending>>, decision: 'approve' | 'reject' = 'approve') {
  const fields = { contentHash: card.contentHash!, decision, decidedAt: new Date().toISOString() };
  return decideOperatorApproval({
    proposalId: card.proposalId, operatorDid: OPERATOR, identity, ...fields,
    operatorSignature: { keyId: operatorKeys.publicKey, alg: 'ed25519', sig: crypto.signSync(canonicalize(fields), operatorKeys.privateKey) },
  });
}

beforeAll(async () => {
  client = new PGlite();
  await client.waitReady;
  await client.exec(`CREATE SCHEMA registry; CREATE SCHEMA auth; CREATE SCHEMA operator;
    CREATE TABLE registry.apps (id text PRIMARY KEY, app_did text, name text, status text,
      revoked_at timestamptz, updated_at timestamptz, secrets jsonb, slug text, public_key text);
  `);
  for (const table of [attestations, identities, operatorApprovals]) {
    const config = getTableConfig(table);
    const columns = config.columns.map(column =>
      `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`);
    await client.exec(`CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(', ')})`);
  }
  // These defaults belong to the real approval table.
  await client.exec(`ALTER TABLE operator.approvals ALTER COLUMN created_at SET DEFAULT now();
    ALTER TABLE operator.approvals ALTER COLUMN updated_at SET DEFAULT now()`);
  mocks.database = drizzle(client);
}, 30_000);
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('AUTH_PRIVATE_KEY', nodeKeys.privateKey);
  vi.stubEnv('OPERATOR_COUNTERSIGN_REQUIRED', 'false');
  mocks.auth.mockResolvedValue({ identity });
  mocks.nodeInfo.mockResolvedValue({ nodeOperatorDid: OPERATOR });
  await client.exec('TRUNCATE registry.apps, auth.attestations, auth.identities, operator.approvals');
  await client.query(`INSERT INTO registry.apps VALUES
    ($1,$2,'Fixture app','active',null,now(),'[{"name":"SESSION_SECRET","kind":"random-32B"}]',
    'fixture-app','retained-app-public-key')`, [APP_ID, APP_DID]);
  await client.query(`INSERT INTO auth.identities (id,public_key,scope,subtype,tier)
    VALUES ($1,$2,'actor','human','established')`, [OPERATOR, operatorKeys.publicKey]);
});

describe('legacy unsigned revocation', () => {
  beforeEach(async () => {
    await client.query("UPDATE registry.apps SET status='revoked', revoked_at=$1", ['2026-12-04T17:37:00Z']);
  });
  it('proposes without a revoke receipt, requires countersign, and signs an honest retained-row reinstatement', async () => {
    const before = await state();
    expect(before.attestations).toEqual([]);
    const card = await pending();
    const detail = {
      appId: APP_ID, appDid: APP_DID, revokedAt: '2026-12-04T17:37:00.000Z',
      revocationId: null, revocationNote: 'legacy revocation, no signed record',
    };
    expect(card.detail).toEqual(detail);
    const { proposalId, source, kind, summary, keysTouched } = card;
    expect(card.contentHash).toBe(computeApprovalContentHash({ proposalId, source, kind, summary, keysTouched, detail }));
    expect((await state()).apps).toEqual(before.apps);
    expect((await state()).attestations).toEqual([]);
    expect((await executeAppReinstateApproval(card)).ok).toBe(false);
    expect(await decideOperatorApproval({
      proposalId, operatorDid: OPERATOR, identity, decision: 'approve',
    })).toMatchObject({ ok: false, status: 400 });
    const approved = await approve(card);
    if (!approved.ok) throw new Error('Approval failed');
    expect((await state()).apps).toEqual(before.apps);
    expect((await executeAppReinstateApproval(approved.card)).ok).toBe(true);
    const after = await state();
    expect(after.apps).toEqual([{ ...before.apps[0], status: 'active', revoked_at: null, updated_at: expect.any(Date) }]);
    expect(after.approvals[0].status).toBe('applied');
    expect(after.attestations).toHaveLength(1);
    const [proof] = after.attestations;
    expect(proof).toMatchObject({
      type: 'registry.app.reinstated', issuer_did: 'did:imajin:fixture-node',
      subject_did: APP_DID, context_id: APP_ID, context_type: 'registry_app',
      payload: { ...detail, authorizedBy: { approvalId: proposalId, operatorDid: OPERATOR, contentHash: card.contentHash } },
    });
    expect(crypto.verifySync(proof.signature as string, canonicalize({
      subject_did: proof.subject_did, type: proof.type, context_id: proof.context_id,
      context_type: proof.context_type, payload: proof.payload, issued_at: (proof.issued_at as Date).getTime(),
    }), nodeKeys.publicKey)).toBe(true);
    expect((await executeAppReinstateApproval(approved.card)).ok).toBe(false);
    expect((await propose()).status).toBe(409);
    expect(await state()).toEqual(after);
  });
  it.each(['receipt-arrived', 'revoked-again', 'active', 'withdrawn', 'signing', 'insert'])(
    'fails closed without partial writes when %s', async failure => {
      const approved = await approve(await pending());
      if (!approved.ok) throw new Error('Approval failed');
      if (failure === 'receipt-arrived') {
        const signature = crypto.signSync(canonicalize({
          subject_did: APP_DID, type: 'registry.app.revoked', context_id: APP_ID,
          context_type: 'registry_app', payload: { appId: APP_ID }, issued_at: Date.parse('2026-12-04T17:37:00Z'),
        }), nodeKeys.privateKey);
        await client.query(`INSERT INTO auth.attestations
          (id,issuer_did,subject_did,type,context_id,context_type,payload,signature,issued_at)
          VALUES ('late-receipt',$1,$2,'registry.app.revoked',$3,'registry_app',$4,$5,'2026-12-04T17:37:00Z')`,
        [OPERATOR, APP_DID, APP_ID, { appId: APP_ID }, signature]);
      }
      if (failure === 'revoked-again') await client.exec("UPDATE registry.apps SET revoked_at=revoked_at + interval '1 second'");
      if (failure === 'active') await client.exec("UPDATE registry.apps SET status='active',revoked_at=null");
      if (failure === 'withdrawn') await client.exec("UPDATE operator.approvals SET status='withdrawn'");
      if (failure === 'signing') vi.stubEnv('AUTH_PRIVATE_KEY', '');
      if (failure === 'insert') await client.exec("ALTER TABLE auth.attestations ADD CONSTRAINT reject_restore CHECK (type <> 'registry.app.reinstated')");
      try {
        const before = await state();
        expect((await executeAppReinstateApproval(approved.card)).ok).toBe(false);
        expect(await state()).toEqual(before);
      } finally {
        if (failure === 'insert') await client.exec('ALTER TABLE auth.attestations DROP CONSTRAINT reject_restore');
      }
    });
  it.each([
    { revocationId: null }, { revocationId: null, revocationNote: 'unsigned' },
    { revocationNote: 'legacy revocation, no signed record' }, { revocationId: '' }, { revocationId: 42 },
  ])('refuses an ambiguous legacy marker %j', async marker => {
    const approved = await approve(await pending());
    if (!approved.ok) throw new Error('Approval failed');
    const before = await state();
    const detail = { appId: APP_ID, appDid: APP_DID, revokedAt: '2026-12-04T17:37:00Z', ...marker };
    expect((await executeAppReinstateApproval({ ...approved.card, detail })).ok).toBe(false);
    expect(await state()).toEqual(before);
  });
  it('cannot propose under an organization identity', async () => {
    mocks.auth.mockResolvedValue({ identity: { ...identity, actingAs: 'did:imajin:org', actingAsRole: 'admin' } });
    const before = await state();
    const response = await propose();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'act_as_not_permitted' });
    expect(await state()).toEqual(before);
  });
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => client?.close());

describe('operator reinstatement proposal and execution', () => {
  beforeEach(async () => {
    // Seed via the unchanged Clear route: the pairing is with a real signed revoke.
    expect((await revoke(new Request('https://fixture.invalid', { method: 'POST' }) as Parameters<typeof revoke>[0],
      { params: Promise.resolve({ appId: APP_ID }) })).status).toBe(200);
  });
  it('only stages pending; countersign preserves the same row, declarations and claim identity with replayable evidence', async () => {
    const before = await state();
    const card = await pending();
    expect((await state()).apps).toEqual(before.apps);
    expect((await state()).attestations).toEqual(before.attestations);
    expect(card).toMatchObject({ source: 'apps', kind: 'apps:reinstate', status: 'pending', operatorDid: OPERATOR,
      detail: { appId: APP_ID, appDid: APP_DID, revocationId: before.attestations[0].id } });
    const { proposalId, source, kind, summary, keysTouched, detail } = card;
    expect(card.contentHash).toBe(computeApprovalContentHash({ proposalId, source, kind, summary, keysTouched, detail }));
    const approved = await approve(card);
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect((await state()).apps).toEqual(before.apps);
    const execution = await executeAppReinstateApproval(approved.card);
    expect(execution.ok).toBe(true);
    const after = await state();
    expect(after.apps).toEqual([{ ...before.apps[0], status: 'active', revoked_at: null, updated_at: expect.any(Date) }]);
    expect(after.approvals[0].status).toBe('applied');
    const proof = after.attestations.find(row => row.type === 'registry.app.reinstated')!;
    expect(proof).toMatchObject({ issuer_did: 'did:imajin:fixture-node', subject_did: APP_DID,
      context_id: APP_ID, context_type: 'registry_app',
      payload: { appId: APP_ID, revocationId: before.attestations[0].id,
        authorizedBy: { approvalId: card.proposalId, operatorDid: OPERATOR, contentHash: card.contentHash } } });
    expect(crypto.verifySync(proof.signature as string, canonicalize({
      subject_did: proof.subject_did, type: proof.type, context_id: proof.context_id,
      context_type: proof.context_type, payload: proof.payload, issued_at: (proof.issued_at as Date).getTime(),
    }), nodeKeys.publicKey)).toBe(true);
    expect(after.attestations.find(row => row.type === 'registry.app.revoked')).toEqual(before.attestations[0]);
    expect((await executeAppReinstateApproval(approved.card)).ok).toBe(false);
    expect(await state()).toEqual(after);
    expect((await propose()).status).toBe(409);
  });
  it.each([
    { id: 'did:imajin:other', scope: 'actor' },
    { ...identity, actingAs: 'did:imajin:org', actingAsRole: 'admin' },
    { ...identity, actingFor: OPERATOR },
    { id: 'did:imajin:agent', scope: 'actor', actingFor: OPERATOR },
  ])('403 for a non-operator/delegated/org context: %j', async context => {
    mocks.auth.mockResolvedValue({ identity: context });
    const before = await state();
    expect((await propose()).status).toBe(403);
    expect(await state()).toEqual(before);
  });
  it('401 for no session and 403 without a configured operator', async () => {
    const before = await state();
    mocks.auth.mockResolvedValueOnce({ error: 'Unauthorized', status: 401 });
    expect((await propose()).status).toBe(401);
    mocks.nodeInfo.mockResolvedValueOnce(null);
    expect((await propose()).status).toBe(403);
    expect(await state()).toEqual(before);
  });
  it('404 for an unknown app; active/expired apps cannot be restored', async () => {
    expect((await propose('missing')).status).toBe(404);
    for (const status of ['active', 'expired']) {
      await client.query('UPDATE registry.apps SET status=$1', [status]);
      const before = await state();
      expect((await propose()).status).toBe(409);
      expect(await state()).toEqual(before);
    }
  });
  it.each(['timestamp', 'context', 'subject', 'type', 'context-type'])('does not pair an unrelated receipt: %s', async change => {
    if (change === 'timestamp') await client.exec("UPDATE registry.apps SET revoked_at=revoked_at + interval '1 second'");
    if (change === 'context') await client.exec("UPDATE auth.attestations SET context_id='another-app'");
    if (change === 'subject') await client.exec("UPDATE auth.attestations SET subject_did='another-did'");
    if (change === 'type') await client.exec("UPDATE auth.attestations SET type='registry.app.expired'");
    if (change === 'context-type') await client.exec("UPDATE auth.attestations SET context_type='another-context'");
    const before = await state();
    const card = await pending();
    expect(card.detail).toMatchObject({ revocationId: null, revocationNote: 'legacy revocation, no signed record' });
    expect((await state()).apps).toEqual(before.apps);
    expect((await state()).attestations).toEqual(before.attestations);
  });
  it('requires a recorded revocation timestamp and returns the actionable reason', async () => {
    await client.exec('UPDATE registry.apps SET revoked_at=null');
    const before = await state();
    const response = await propose();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Revocation timestamp required' });
    expect(await state()).toEqual(before);
  });
  it('requires a real countersignature even with the generic flag off; invalid signatures and other deciders write nothing', async () => {
    const card = await pending();
    const before = await state();
    const params = { proposalId: card.proposalId, operatorDid: OPERATOR, identity, decision: 'approve' as const };
    expect(await decideOperatorApproval(params)).toMatchObject({ ok: false, status: 400 });
    expect(await decideOperatorApproval({ ...params, operatorDid: 'did:imajin:other' })).toMatchObject({ ok: false, status: 403 });
    expect(await decideOperatorApproval({ ...params, identity: { ...identity, actingAs: 'did:imajin:org' } })).toMatchObject({ ok: false, status: 403 });
    expect(await decideOperatorApproval({ ...params, decidedAt: new Date().toISOString(),
      operatorSignature: { keyId: operatorKeys.publicKey, alg: 'ed25519', sig: crypto.signSync('different content', operatorKeys.privateKey) },
    })).toMatchObject({ ok: false, status: 400 });
    expect(await state()).toEqual(before);
    expect((await executeAppReinstateApproval(card)).ok).toBe(false);
    expect((await executeAppReinstateApproval({ ...card, status: 'approved' })).ok).toBe(false);
  });
  it('reject leaves the app revoked and cannot execute', async () => {
    const card = await pending();
    const before = (await state()).apps;
    const result = await approve(card, 'reject');
    expect(result.ok).toBe(true);
    if (result.ok) expect((await executeAppReinstateApproval(result.card)).ok).toBe(false);
    expect((await state()).apps).toEqual(before);
  });
  it.each(['revoked-again', 'active', 'receipt', 'withdrawn', 'signing', 'insert'])('fails closed and rolls back on %s', async failure => {
    const result = await approve(await pending());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (failure === 'revoked-again') await client.exec("UPDATE registry.apps SET revoked_at=revoked_at + interval '1 second'");
    if (failure === 'active') await client.exec("UPDATE registry.apps SET status='active',revoked_at=null");
    if (failure === 'receipt') await client.exec("UPDATE auth.attestations SET context_id='different-app'");
    if (failure === 'withdrawn') await client.exec("UPDATE operator.approvals SET status='withdrawn'");
    if (failure === 'signing') vi.stubEnv('AUTH_PRIVATE_KEY', '');
    if (failure === 'insert') await client.exec("ALTER TABLE auth.attestations ADD CONSTRAINT reject_restore CHECK (type <> 'registry.app.reinstated')");
    try {
      const before = await state();
      expect((await executeAppReinstateApproval(result.card)).ok).toBe(false);
      expect(await state()).toEqual(before);
    } finally {
      if (failure === 'insert') await client.exec('ALTER TABLE auth.attestations DROP CONSTRAINT reject_restore');
    }
  });
  it.each([null, {}, { appId: APP_ID }, { appId: APP_ID, appDid: APP_DID, revocationId: 'att', revokedAt: 'invalid' }])(
    'refuses malformed execution detail %j', async detail => {
      const result = await approve(await pending());
      if (!result.ok) throw new Error('Approval failed');
      const before = await state();
      expect((await executeAppReinstateApproval({ ...result.card, detail })).ok).toBe(false);
      expect(await state()).toEqual(before);
    });
  it('sanitizes proposal storage failures', async () => {
    await client.exec("ALTER TABLE operator.approvals ADD CONSTRAINT reject_proposal CHECK (kind <> 'apps:reinstate')");
    try {
      const before = await state();
      const response = await propose();
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Reinstatement proposal unavailable' });
      expect(await state()).toEqual(before);
    } finally {
      await client.exec('ALTER TABLE operator.approvals DROP CONSTRAINT reject_proposal');
    }
  });
});
