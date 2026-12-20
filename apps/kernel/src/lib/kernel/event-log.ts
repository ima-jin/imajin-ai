import { and, asc, eq, sql } from 'drizzle-orm';
import { db, attestations } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { canonicalize, crypto, type AttestationType } from '@imajin/auth';
import { eventLogSigningIdentity } from './event-log-signing';
import {
  eventLogAdapter, eventLogDivergence, eventLogHash, readEventLogSnapshot,
  type EventLogAdapter, type ObservedEvent,
} from './event-log-adapter';
import { requireRemoteMcpRead, invokeRemoteMcp, remoteId, type RemoteOwner } from './remote-mcp';
import { ExternalMcpError } from './external-mcp-policy';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type RecordRow = typeof attestations.$inferSelect;
interface Registration { connectionId: string; agentDid: string; adapter: EventLogAdapter }
const contextType = 'connector.event-log';
const registered = 'connector.event-log.registered';
const witnessed = 'connector.event-log.witnessed';
const diverged = 'connector.event-log.diverged';
const streamId = (ownerDid: string, id: string, tool: string) => eventLogHash([ownerDid, id, tool]);

function history(executor: Pick<Transaction, 'select'>, ownerDid: string, contextId: string) {
  return executor.select().from(attestations).where(and(
    eq(attestations.subjectDid, ownerDid), eq(attestations.issuerDid, ownerDid),
    eq(attestations.contextType, contextType), eq(attestations.contextId, contextId),
  )).orderBy(asc(attestations.issuedAt), asc(attestations.id));
}
/** Follow predecessor pointers, not wall-clock or random-id ordering. */
function ordered(rows: RecordRow[]): RecordRow[] {
  const successors = new Map(rows.map(row => [row.prevEventRef, row]));
  const result: RecordRow[] = [];
  let row = successors.get(null);
  while (row && result.length < rows.length) { result.push(row); row = successors.get(row.id); }
  if (result.length !== rows.length || successors.size !== rows.length) throw new Error('Invalid witnessed chain');
  return result;
}
function verifyHistory(rows: RecordRow[], publicKey: string) {
  let previous: RecordRow | undefined;
  for (const row of rows) {
    const payload = row.payload as Record<string, unknown> | null;
    const valid = payload?.previousId === (previous?.id ?? null)
      && payload?.previousHash === (previous ? eventLogHash({ id: previous.id, payload: previous.payload, signature: previous.signature }) : null)
      && crypto.verifySync(row.signature, canonicalize({
        subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
        context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
      }), publicKey);
    if (!valid) throw new Error('Invalid witnessed chain');
    previous = row;
  }
}
async function lock(tx: Transaction, contextId: string) {
  const lockKey = `event-log:${contextId}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
}
async function append(tx: Transaction, ownerDid: string, contextId: string, type: AttestationType,
  payload: Record<string, unknown>, previous: RecordRow | undefined,
  signer: Awaited<ReturnType<typeof eventLogSigningIdentity>>) {
  const row = await prepareMechanicalAttestation({
    subjectDid: ownerDid, type, contextId, contextType,
    payload: {
      ...payload, observedAt: new Date().toISOString(),
      previousId: previous?.id ?? null,
      previousHash: previous ? eventLogHash({ id: previous.id, payload: previous.payload, signature: previous.signature }) : null,
    },
  }, undefined, signer);
  const [inserted] = await tx.insert(attestations).values({
    ...row, prevEventRef: previous?.id ?? null, disclosureScope: 'parties',
  }).returning();
  return inserted;
}

/** Called under the existing native-owner gate; adapter declarations contain no business values. */
export async function registerEventLog(owner: RemoteOwner, connectionId: string, raw: unknown) {
  const parsed = eventLogAdapter.safeParse(raw);
  if (!remoteId.safeParse(connectionId).success || !parsed.success) throw new ExternalMcpError(400, 'Invalid event-log adapter');
  const adapter = parsed.data;
  const signer = await eventLogSigningIdentity(owner.ownerDid);
  const { agentDid } = await requireRemoteMcpRead(owner.ownerDid, connectionId, adapter.tool);
  const contextId = streamId(owner.ownerDid, connectionId, adapter.tool);
  const config: Registration = { connectionId, agentDid, adapter };
  await db.transaction(async tx => {
    await lock(tx, contextId);
    const rows = ordered(await history(tx, owner.ownerDid, contextId));
    verifyHistory(rows, crypto.getPublicKey(signer.privateKey));
    if (rows.length) {
      const previous = rows[0].payload as Record<string, unknown>;
      if (eventLogHash(previous.registration) !== eventLogHash(config)) throw new ExternalMcpError(409, 'Event-log declaration is immutable');
      return;
    }
    await append(tx, owner.ownerDid, contextId, registered, { registration: config, actorDid: owner.actorDid }, undefined, signer);
  });
  return { contextId, registered: true };
}

/** Owner-scoped retained history, including revoked connections; no source/custody I/O. */
export async function readEventLog(ownerDid: string, contextId: string, before?: string) {
  const rows = ordered(await history(db, ownerDid, contextId)).reverse();
  const start = before ? rows.findIndex(row => row.id === before) + 1 : 0;
  if (before && !start) throw new ExternalMcpError(400, 'Invalid event-log cursor');
  const records = rows.slice(start, start + 100);
  return { records, nextBefore: rows.length > start + 100 ? records.at(-1)!.id : null };
}

export async function pollEventLog(registration: RecordRow) {
  const ownerDid = registration.subjectDid;
  const contextId = registration.contextId!;
  const config = registration.payload as { registration: Registration };
  const { connectionId, agentDid } = config.registration;
  const adapter = eventLogAdapter.parse(config.registration.adapter);
  if (registration.issuerDid !== ownerDid || registration.type !== registered
    || registration.contextType !== contextType || contextId !== streamId(ownerDid, connectionId, adapter.tool)) {
    throw new Error('Invalid event-log registration');
  }
  const before = ordered(await history(db, ownerDid, contextId));
  // Signer admission before remote I/O; live purpose custody is fetched again at commit.
  const admittedSigner = await eventLogSigningIdentity(ownerDid);
  if (eventLogHash(before[0] ?? null) !== eventLogHash(registration)) throw new Error('Invalid event-log registration');
  verifyHistory(before, crypto.getPublicKey(admittedSigner.privateKey));
  const snapshot = await readEventLogSnapshot(adapter, args =>
    invokeRemoteMcp(ownerDid, agentDid, connectionId, adapter.tool, args, true));
  const signer = await eventLogSigningIdentity(ownerDid);
  return db.transaction(async tx => {
    await lock(tx, contextId);
    const rows = ordered(await history(tx, ownerDid, contextId));
    verifyHistory(rows, crypto.getPublicKey(signer.privateKey));
    let previous = rows.at(-1);
    // A concurrent poll committed while this snapshot was in flight. Do not compare stale history.
    if (previous?.id !== before.at(-1)?.id) return { ingested: 0, divergence: false, skipped: true };
    const baseline = rows.filter(row => row.type === witnessed)
      .map(row => (row.payload as { event: ObservedEvent }).event);
    const divergence = eventLogDivergence(baseline, snapshot);
    if (divergence) {
      const latest = rows.findLast(row => row.type === diverged);
      if ((latest?.payload as { snapshotHash?: string } | undefined)?.snapshotHash !== divergence.snapshotHash) {
        await append(tx, ownerDid, contextId, diverged, { ...divergence, assertion: 'observed-divergence' }, previous, signer);
      }
      return { ingested: 0, divergence: true, skipped: false };
    }
    for (const event of snapshot.slice(baseline.length)) {
      previous = await append(tx, ownerDid, contextId, witnessed, { assertion: 'observed', event }, previous, signer);
    }
    return { ingested: snapshot.length - baseline.length, divergence: false, skipped: false };
  });
}

export async function pollEventLogs() {
  const registrations = await db.select().from(attestations).where(eq(attestations.type, registered));
  const outcome = { polled: 0, ingested: 0, divergences: 0, failed: 0 };
  for (const registration of registrations) {
    try {
      const result = await pollEventLog(registration);
      outcome.polled++;
      outcome.ingested += result.ingested;
      if (result.divergence) outcome.divergences++;
    } catch { outcome.failed++; /* Never log source content, cursor, credentials or adapter errors. */ }
  }
  return outcome;
}
