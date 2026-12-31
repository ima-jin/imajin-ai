import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { canonicalize, crypto } from '@imajin/auth';
import { wrapFieldKey } from '@imajin/vault-core';
import { db, attestations, identities, identityMembers } from '@/src/db';
import { getNodeSigningIdentity, getNodeXPrivateKey } from '@/src/lib/vault/sealing';
import { sealAgentKeyToBox } from '@/src/lib/vault/agent-key-delivery';
import { parseOperatorSignature, verifyOperatorCountersignature } from '@/src/lib/notify/operator-countersign';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import { InstanceError, instanceHistory, requireBusiness } from './instance-registry';
import { projectInstance } from './instance-events';
import { BOX_CLAIM_TTL_MS, boxClaimContent, boxClaimRevokeContent, boxRecipientContent } from './box-claim-contract';
import { didFromPublicKey } from './crypto';
import { latestTailnetConfig, tailnetHistory } from './box-tailnet-history';
import { sealTailnetKeyToBox } from '@/src/lib/vault/tailnet-key';

type Transaction = Pick<typeof db, 'select' | 'insert'>;
type ClaimData = {
  instanceId: string; ownerDid: string; agentDid: string; boxPublicKey: string;
  codeHash: string; tokenHash: string; expiresAt: number;
  tailnetConfigId?: string;
  recipient?: { did: string; publicKey: string; proof: string };
};
const CONTEXT = 'agent.box-claim';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function claimObject(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !fields.includes(key))) throw new InstanceError('Invalid claim fields', 400);
  return value as Record<string, unknown>;
}
export function claimString(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new InstanceError('Invalid claim value', 400);
  return value;
}
export const INSTANCE_ID = /^inst_[a-zA-Z0-9_-]{1,100}$/;
export const CLAIM_CODE = /^[A-F0-9]{12}$/;

async function audit(tx: Transaction, id: string, type: 'instance.claim.issued' | 'instance.claim.approved' | 'instance.claim.consumed' | 'instance.claim.revoked', data: ClaimData, extra = {}) {
  const signer = getNodeSigningIdentity();
  const row = await prepareMechanicalAttestation({
    subjectDid: data.agentDid, type, contextId: id, contextType: CONTEXT, payload: { ...data, ...extra },
  }, undefined, { issuerDid: signer.senderDid, privateKey: signer.privateKeyHex });
  await tx.insert(attestations).values(row);
}

export function requireUnrevokedClaim(rows: Array<{ type: string }>) {
  if (rows.some(row => row.type === 'instance.claim.revoked')) throw new InstanceError('Claim revoked', 403);
}

/** Never trust a stored selector or transition without its node signature. */
function verified(row: typeof attestations.$inferSelect) {
  const signer = getNodeSigningIdentity();
  if (row.issuerDid !== signer.senderDid || !crypto.verifySync(row.signature, canonicalize({
    subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
    context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
  }), signer.senderPubkey)) throw new Error('Invalid claim history');
  return row.payload as ClaimData;
}

export async function claims(tx: Transaction, instanceId: string) {
  const rows = await tx.select().from(attestations).where(and(
    eq(attestations.contextType, CONTEXT), sql`${attestations.payload}->>'instanceId' = ${instanceId}`,
  ));
  for (const row of rows) verified(row);
  return rows;
}

/** Public claim state only; never expose codes, hashes, envelopes or bootstrap keys. */
export function boxClaimState(instanceId: string, ownerDid: string, agentDid: string) {
  return db.transaction(async tx => {
    const rows = await claims(tx, instanceId);
    const data = rows.map(row => ({ type: row.type, payload: row.payload as ClaimData }));
    if (data.some(row => row.payload.ownerDid !== ownerDid || row.payload.agentDid !== agentDid)) {
      throw new Error('Foreign claim history');
    }
    if (data.some(row => row.type === 'instance.claim.revoked')) return 'unclaimed' as const;
    if (data.some(row => row.type === 'instance.claim.consumed')) return 'claimed' as const;
    if (data.some(row => row.type === 'instance.claim.approved' && row.payload.expiresAt > Date.now())) return 'approved' as const;
    return 'unclaimed' as const;
  });
}

/** Owner-signed withdrawal is append-only, including after exchange and expiry. */
export function revokeBoxClaim(ownerDid: string, actorDid: string, instanceId: string, raw: unknown) {
  const input = claimObject(raw, ['claimId', 'decidedAt', 'operatorSignature']);
  const claimId = claimString(input.claimId, /^bclaim_[a-f0-9]{32}$/);
  const decidedAt = claimString(input.decidedAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  if (!Number.isFinite(Date.parse(decidedAt)) || Math.abs(Date.now() - Date.parse(decidedAt)) > 60_000) {
    throw new InstanceError('Stale approval', 400);
  }
  const parsed = parseOperatorSignature(input.operatorSignature);
  if (!parsed.ok || !parsed.value) throw new InstanceError('Owner signature required', 400);
  const signature = parsed.value;
  return db.transaction(async tx => {
    await lockInstance(tx, instanceId, ownerDid);
    await requireLiveOwner(tx, ownerDid, actorDid);
    const contentHash = boxClaimRevokeContent(instanceId, claimId, ownerDid);
    const check = await verifyOperatorCountersignature(actorDid, {
      contentHash, decision: 'approve', decidedAt,
    }, signature, tx);
    if (!check.ok) throw new InstanceError('Invalid owner signature', 403);
    const history = await claims(tx, instanceId);
    const approved = history.find(row => row.contextId === claimId && row.type === 'instance.claim.approved');
    if (!approved) throw new InstanceError('Approved claim not found', 404);
    if (!history.some(row => row.type === 'instance.claim.revoked')) {
      await audit(tx, claimId, 'instance.claim.revoked', verified(approved),
        { actorDid, decidedAt, contentHash, operatorSignature: signature });
    }
    return { status: 'revoked', instanceId };
  });
}

/** Re-resolve signed claim/instance state on every box authentication and vault access. */
export function requireBoxRecipient(recipientDid: string, expectedOwner?: string, executor?: Transaction) {
  const check = async (tx: Transaction) => {
    const [identity] = await tx.select().from(identities).where(eq(identities.id, recipientDid)).limit(1);
    const instanceId = (identity?.metadata as { instanceId?: unknown } | null)?.instanceId;
    if (identity?.scope !== 'actor' || identity.subtype !== 'box' || identity.suspendedAt || typeof instanceId !== 'string') {
      throw new InstanceError('Box recipient unavailable', 403);
    }
    const instance = await requireClaimedInstance(tx, instanceId, expectedOwner);
    const history = await claims(tx, instanceId);
    const consumed = history.find(row => row.type === 'instance.claim.consumed');
    const data = consumed && verified(consumed);
    if (!consumed || !data?.recipient || data.ownerDid !== instance.ownerDid || data.agentDid !== instance.agentDid
      || data.recipient.did !== recipientDid || data.recipient.publicKey !== identity.publicKey) {
      throw new InstanceError('Box recipient unavailable', 403);
    }
    parseBoxRecipient(data.recipient, instanceId, data.boxPublicKey);
    const approved = history.find(row => row.contextId === consumed.contextId && row.type === 'instance.claim.approved');
    if (!approved || canonicalize(verified(approved).recipient) !== canonicalize(data.recipient)) {
      throw new InstanceError('Box approval unavailable', 403);
    }
    return { recipientDid, instanceId, ownerDid: instance.ownerDid, agentDid: instance.agentDid };
  };
  return executor ? check(executor) : db.transaction(check);
}

function parseBoxRecipient(raw: unknown, instanceId: string, boxPublicKey: string) {
  const input = claimObject(raw, ['did', 'publicKey', 'proof']);
  const publicKey = claimString(input.publicKey, /^[a-f0-9]{64}$/);
  const did = claimString(input.did, /^did:imajin:[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  const proof = claimString(input.proof, /^[a-f0-9]{128}$/);
  if (did !== didFromPublicKey(publicKey)
    || !crypto.verifySync(proof, boxRecipientContent(instanceId, boxPublicKey, did, publicKey), publicKey)) {
    throw new InstanceError('Invalid box recipient proof', 403);
  }
  return { did, publicKey, proof };
}

async function registerBoxRecipient(tx: Transaction, data: ClaimData) {
  if (!data.recipient) return;
  const recipient = parseBoxRecipient(data.recipient, data.instanceId, data.boxPublicKey);
  const inserted = await tx.insert(identities).values({
    id: recipient.did, publicKey: recipient.publicKey, scope: 'actor', subtype: 'box', tier: 'preliminary',
    metadata: { instanceId: data.instanceId, serviceOf: [data.ownerDid] },
  }).onConflictDoNothing().returning({ id: identities.id });
  if (!inserted.length) throw new InstanceError('Recipient already registered', 409);
}

export async function lockInstance(tx: Transaction, instanceId: string, expectedOwner?: string) {
  const [genesis] = await tx.select().from(attestations).where(and(
    eq(attestations.contextType, 'agent.instance'), eq(attestations.contextId, instanceId),
    eq(attestations.type, 'instance.created'),
  )).limit(1);
  const ownerDid = (genesis?.payload as { ownerDid?: string } | undefined)?.ownerDid;
  if (!ownerDid || (expectedOwner && ownerDid !== expectedOwner)) throw new InstanceError('Instance not found', 404);
  await requireBusiness(ownerDid, tx, true);
  const event = projectInstance(await instanceHistory(ownerDid, tx, instanceId));
  if (!event) throw new InstanceError('Instance not found', 404);
  if (event.payload.target !== 'owner-box' || event.type === 'instance.destroyed') {
    throw new InstanceError('Instance cannot be claimed', 409);
  }
  return event.payload;
}

export async function requireClaimedInstance(tx: Transaction, instanceId: string, expectedOwner?: string) {
  const instance = await lockInstance(tx, instanceId, expectedOwner);
  const history = await claims(tx, instanceId);
  requireUnrevokedClaim(history);
  if (!history.some(row => row.type === 'instance.claim.consumed')) {
    throw new InstanceError('Instance has not been claimed', 409);
  }
  return instance;
}

export async function requireLiveOwner(tx: Transaction, ownerDid: string, actorDid: string) {
  const [membership] = await tx.select().from(identityMembers).where(and(
    eq(identityMembers.identityDid, ownerDid), eq(identityMembers.memberDid, actorDid), isNull(identityMembers.removedAt),
  )).for('share');
  const [human] = await tx.select().from(identities).where(eq(identities.id, actorDid)).for('share');
  if (membership?.role !== 'owner' || (membership.allowedServices && !membership.allowedServices.includes('auth'))
    || !human || human.suspendedAt || human.subtype !== 'human') {
    throw new InstanceError('Current human owner required', 403);
  }
}

export function issueBoxClaim(raw: unknown) {
  const input = claimObject(raw, ['instanceId', 'boxPublicKey', 'recipient']);
  const instanceId = claimString(input.instanceId, INSTANCE_ID);
  const boxPublicKey = claimString(input.boxPublicKey, /^[a-f0-9]{64}$/);
  // Reject low-order X25519 points before storing an unusable claim.
  try { wrapFieldKey(Buffer.alloc(32), boxPublicKey, getNodeXPrivateKey()); }
  catch { throw new InstanceError('Invalid box public key', 400); }
  const recipient = input.recipient === undefined ? undefined : parseBoxRecipient(input.recipient, instanceId, boxPublicKey);
  return db.transaction(async tx => {
    const instance = await lockInstance(tx, instanceId);
    if (instance.harness === 'github-actions' && !recipient) throw new InstanceError('CI box recipient required', 400);
    const history = await claims(tx, instanceId);
    requireUnrevokedClaim(history);
    if (history.some(row => row.type === 'instance.claim.consumed')) throw new InstanceError('Instance already claimed', 409);
    const live = history.filter(row => row.type === 'instance.claim.issued' && verified(row).expiresAt > Date.now());
    if (live.length >= 5) throw new InstanceError('Too many pending claims; wait for expiry', 429);
    const code = randomBytes(6).toString('hex').toUpperCase();
    const exchangeToken = randomBytes(32).toString('hex');
    const claimId = `bclaim_${randomBytes(16).toString('hex')}`;
    const data: ClaimData = { instanceId, ownerDid: instance.ownerDid, agentDid: instance.agentDid,
      boxPublicKey, codeHash: hash(code), tokenHash: hash(exchangeToken), expiresAt: Date.now() + BOX_CLAIM_TTL_MS,
      ...(recipient ? { recipient } : {}) };
    await audit(tx, claimId, 'instance.claim.issued', data);
    return { claimId, code, exchangeToken, agentDid: instance.agentDid, expiresAt: data.expiresAt, pollInterval: 5,
      ...(recipient ? { recipientDid: recipient.did } : {}) };
  });
}

export function approveBoxClaim(ownerDid: string, actorDid: string, instanceId: string, raw: unknown) {
  const input = claimObject(raw, ['code', 'decidedAt', 'operatorSignature']);
  const code = claimString(input.code, CLAIM_CODE);
  const decidedAt = claimString(input.decidedAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  if (!Number.isFinite(Date.parse(decidedAt)) || Math.abs(Date.now() - Date.parse(decidedAt)) > 60_000) {
    throw new InstanceError('Stale approval', 400);
  }
  const parsed = parseOperatorSignature(input.operatorSignature);
  if (!parsed.ok || !parsed.value) throw new InstanceError('Owner signature required', 400);
  const signature = parsed.value;
  return db.transaction(async tx => {
    await lockInstance(tx, instanceId, ownerDid);
    await requireLiveOwner(tx, ownerDid, actorDid);
    const contentHash = boxClaimContent(instanceId, code, ownerDid);
    const check = await verifyOperatorCountersignature(actorDid, {
      contentHash, decision: 'approve', decidedAt,
    }, signature, tx);
    if (!check.ok) throw new InstanceError('Invalid owner signature', 403);
    const history = await claims(tx, instanceId);
    requireUnrevokedClaim(history);
    const issued = history.find(row => row.type === 'instance.claim.issued' && verified(row).codeHash === hash(code));
    if (!issued) throw new InstanceError('Claim not found', 404);
    const data = verified(issued);
    if (data.expiresAt <= Date.now()) throw new InstanceError('Claim expired', 410);
    if (history.some(row => row.type === 'instance.claim.consumed')
      || history.some(row => row.contextId === issued.contextId && row.type === 'instance.claim.approved')) {
      throw new InstanceError('Claim already approved or consumed', 409);
    }
    const tailnet = latestTailnetConfig(await tailnetHistory(tx, instanceId));
    await registerBoxRecipient(tx, data);
    await audit(tx, issued.contextId!, 'instance.claim.approved', {
      ...data, ...(tailnet ? { tailnetConfigId: tailnet.configId } : {}),
    }, { actorDid, decidedAt, contentHash, operatorSignature: signature });
    return { status: 'approved', instanceId };
  });
}

export function exchangeBoxClaim(raw: unknown) {
  const input = claimObject(raw, ['instanceId', 'claimId', 'exchangeToken']);
  const instanceId = claimString(input.instanceId, INSTANCE_ID);
  const claimId = claimString(input.claimId, /^bclaim_[a-f0-9]{32}$/);
  const token = claimString(input.exchangeToken, /^[a-f0-9]{64}$/);
  return db.transaction(async tx => {
    const instance = await lockInstance(tx, instanceId);
    const history = await claims(tx, instanceId);
    const issued = history.find(row => row.type === 'instance.claim.issued' && row.contextId === claimId);
    if (!issued || verified(issued).tokenHash !== hash(token)) throw new InstanceError('Claim not found', 404);
    requireUnrevokedClaim(history);
    const data = verified(issued);
    if (data.expiresAt <= Date.now()) throw new InstanceError('Claim expired', 410);
    if (history.some(row => row.type === 'instance.claim.consumed')) throw new InstanceError('Claim consumed', 410);
    const approval = history.find(row => row.contextId === claimId && row.type === 'instance.claim.approved');
    if (!approval) {
      throw new InstanceError('Approval pending', 428);
    }
    await requireLiveOwner(tx, data.ownerDid, (approval.payload as { actorDid: string }).actorDid);
    if (data.expiresAt <= Date.now()) throw new InstanceError('Claim expired', 410);
    if (instance.harness === 'github-actions') {
      if (!data.recipient) throw new InstanceError('CI box recipient required', 403);
      await audit(tx, claimId, 'instance.claim.consumed', data);
      return { instanceId, recipientDid: data.recipient.did };
    }
    const sealed = await sealAgentKeyToBox(tx, data.ownerDid, data.agentDid, data.boxPublicKey);
    const approved = verified(approval);
    const config = latestTailnetConfig(await tailnetHistory(tx, instanceId));
    if (config?.configId !== approved.tailnetConfigId) throw new InstanceError('Tailnet selection changed', 409);
    const tailnet = config ? await sealTailnetKeyToBox(tx, config, data.boxPublicKey) : undefined;
    if (data.expiresAt <= Date.now()) throw new InstanceError('Claim expired', 410);
    await audit(tx, claimId, 'instance.claim.consumed', data);
    return { instanceId, ...sealed, ...(tailnet ? { tailnet } : {}) };
  });
}
