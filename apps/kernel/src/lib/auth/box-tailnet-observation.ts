import { isIP } from 'node:net';
import { canonicalize, crypto } from '@imajin/auth';
import { eq } from 'drizzle-orm';
import { db, identities } from '@/src/db';
import { claimObject, claimString, INSTANCE_ID, requireClaimedInstance, requireLiveOwner } from './box-claims';
import { getInstance, InstanceError } from './instance-registry';
import { latestTailnetConfig, recordTailnet, tailnetHistory, type TailnetTransaction } from './box-tailnet-history';
import { tailnetMessage, tailnetPolicyFix, tailnetReadinessDeclaration } from '../../../../../deploy/owner-box/tailnet-contract.mjs';

export type TailnetObservation = {
  instanceId: string; configId: string; status: 'ok' | 'failed'; joined: boolean; tagApplied: boolean;
  tailnet: string | null; ips: string[]; dnsName: string | null; sshdListening: boolean;
  at: string; nonce: string; signature: string;
};
const FRESH_MS = 150_000;
const CONFIRM_MS = 15 * 60_000;

function tailnetAddress(ip: unknown) {
  if (typeof ip !== 'string' || !isIP(ip)) return false;
  const octets = ip.split('.');
  return (octets[0] === '100' && Number(octets[1]) >= 64 && Number(octets[1]) <= 127)
    || ip.startsWith('fd7a:115c:a1e0:');
}

export function parseTailnetObservation(raw: unknown): TailnetObservation {
  const value = claimObject(raw, ['instanceId', 'configId', 'status', 'joined', 'tagApplied',
    'tailnet', 'ips', 'dnsName', 'sshdListening', 'at', 'nonce', 'signature']);
  claimString(value.instanceId, INSTANCE_ID);
  claimString(value.configId, /^tnet_[a-f0-9]{32}$/);
  claimString(value.nonce, /^[a-f0-9]{32}$/);
  claimString(value.signature, /^[a-f0-9]{128}$/);
  claimString(value.at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  if (!['ok', 'failed'].includes(String(value.status)) || typeof value.joined !== 'boolean'
    || typeof value.tagApplied !== 'boolean' || typeof value.sshdListening !== 'boolean') {
    throw new InstanceError('Invalid tailnet observation', 400);
  }
  if (value.tailnet !== null) claimString(value.tailnet, /^[a-zA-Z0-9][a-zA-Z0-9.@_-]{0,252}$/);
  if (value.dnsName !== null) claimString(value.dnsName, /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/);
  if (!Array.isArray(value.ips) || value.ips.length > 8 || !value.ips.every(tailnetAddress)) {
    throw new InstanceError('Invalid tailnet addresses', 400);
  }
  if (value.status === 'ok' && (!value.joined || !value.tagApplied || !value.tailnet || value.ips.length === 0)) {
    throw new InstanceError('Incomplete tailnet observation', 400);
  }
  return value as TailnetObservation;
}

function connectivity(value: TailnetObservation) {
  const { configId, status, joined, tagApplied, tailnet, ips, dnsName, sshdListening } = value;
  return canonicalize({ configId, status, joined, tagApplied, tailnet, ips, dnsName, sshdListening });
}

function latestObservation(rows: Awaited<ReturnType<typeof tailnetHistory>>) {
  return rows.filter(row => row.type === 'instance.tailnet.observed')
    .sort((a, b) => a.issuedAt.getTime() - b.issuedAt.getTime()).at(-1);
}

export function observeTailnet(instanceId: string, raw: unknown) {
  const input = parseTailnetObservation(raw);
  if (input.instanceId !== instanceId) throw new InstanceError('Foreign tailnet instance', 403);
  return db.transaction(async tx => {
    const instance = await requireClaimedInstance(tx, instanceId);
    const [agent] = await tx.select().from(identities).where(eq(identities.id, instance.agentDid)).for('share');
    if (!agent || agent.suspendedAt || !crypto.verifySync(input.signature, tailnetMessage(input), agent.publicKey)) {
      throw new InstanceError('Invalid tailnet signature', 403);
    }
    const rows = await tailnetHistory(tx, instanceId);
    const config = latestTailnetConfig(rows);
    if (config?.configId !== input.configId || (input.tailnet !== null && config.tailnet !== input.tailnet)) {
      throw new InstanceError('Foreign tailnet configuration', 409);
    }
    const existing = rows.find(row => row.id === `tnobs_${input.nonce}`);
    if (existing) {
      if (canonicalize(existing.payload) !== canonicalize(input)) throw new InstanceError('Tailnet replay conflict', 409);
      return { accepted: true };
    }
    if (!Number.isFinite(Date.parse(input.at)) || Math.abs(Date.now() - Date.parse(input.at)) > 60_000) {
      throw new InstanceError('Stale tailnet proof', 400);
    }
    const latest = latestObservation(rows)?.payload as TailnetObservation | undefined;
    if (latest && Date.parse(input.at) <= Date.parse(latest.at)) throw new InstanceError('Older tailnet observation', 409);
    await recordTailnet(tx, instance, 'instance.tailnet.observed', { ...input }, `tnobs_${input.nonce}`);
    const readiness = projectTailnetReadiness(await tailnetHistory(tx, instanceId));
    return { accepted: true, ownerSshReachable: readiness.check?.status === 'passed' };
  });
}

function localReady(row: ReturnType<typeof latestObservation>) {
  const value = row?.payload as TailnetObservation | undefined;
  return !!row && Date.now() - row.issuedAt.getTime() < FRESH_MS && value?.status === 'ok'
    && value.joined && value.tagApplied && value.sshdListening;
}

export async function tailnetReadiness(ownerDid: string, instanceId: string) {
  await getInstance(ownerDid, instanceId);
  return readTailnetReadiness(instanceId);
}

/** Trusted projection; external callers must first authorize the owning instance. */
export async function readTailnetReadiness(instanceId: string) {
  return projectTailnetReadiness(await tailnetHistory(db, instanceId));
}

export function projectTailnetReadiness(rows: Awaited<ReturnType<typeof tailnetHistory>>) {
  const config = latestTailnetConfig(rows);
  if (!config) return { configured: false };
  const observation = latestObservation(rows);
  const value = observation?.payload as TailnetObservation | undefined;
  const invalidations = rows.filter(row => row.type === 'instance.tailnet.observed'
    && value && connectivity(row.payload as TailnetObservation) !== connectivity(value)).length;
  const confirmation = rows.findLast(row => row.type === 'instance.tailnet.confirmed'
    && Date.now() - row.issuedAt.getTime() < CONFIRM_MS
    && row.payload && (row.payload as { invalidations: number }).invalidations === invalidations
    && (row.payload as { connectivity: string }).connectivity === (value ? connectivity(value) : null));
  const ready = localReady(observation);
  return { configured: true, config, declaration: tailnetReadinessDeclaration(), observation: observation ?? null,
    check: { id: 'owner-tailnet-ssh', status: ready && confirmation ? 'passed' : 'pending',
      verification: 'owner-confirmed', locallyReady: ready, observationId: observation?.id ?? null,
      confirmedAt: confirmation?.issuedAt.toISOString() ?? null,
      freshForMs: FRESH_MS, confirmationForMs: CONFIRM_MS, fix: tailnetPolicyFix(config.tag) } };
}

export function confirmTailnet(ownerDid: string, actorDid: string, instanceId: string, raw: unknown) {
  const input = claimObject(raw, ['observationId']);
  const observationId = claimString(input.observationId, /^tnobs_[a-f0-9]{32}$/);
  return db.transaction(async (tx: TailnetTransaction) => {
    const instance = await requireClaimedInstance(tx, instanceId, ownerDid);
    await requireLiveOwner(tx, ownerDid, actorDid);
    const rows = await tailnetHistory(tx, instanceId);
    const observation = latestObservation(rows);
    if (observation?.id !== observationId || !localReady(observation)) {
      throw new InstanceError('Refresh the local readiness check before confirming', 409);
    }
    await recordTailnet(tx, instance, 'instance.tailnet.confirmed', {
      actorDid, ownerDid, instanceId, observationId,
      connectivity: connectivity(observation.payload as TailnetObservation),
      invalidations: rows.filter(row => row.type === 'instance.tailnet.observed'
        && connectivity(row.payload as TailnetObservation) !== connectivity(observation.payload as TailnetObservation)).length,
    });
    return { confirmed: true, verification: 'owner-confirmed' };
  });
}
