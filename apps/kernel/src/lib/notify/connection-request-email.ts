import { randomUUID } from 'node:crypto';
import { getClient } from '@imajin/db';
import type { PreparedMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import type { MailDeliverySafety } from '@/src/lib/kernel/mail-delivery-error';

export const CONNECTION_REQUEST_SCOPE = 'connection:request-received';
let signerModule: Promise<typeof import('@/src/lib/auth/emit-mechanical-attestation')> | undefined;

/** This scope never accepts an address supplied by the sender, including in stored/WS data. */
export function sanitizeConnectionRequestData(scope: string, data: Record<string, unknown>): Record<string, unknown> {
  if (scope !== CONNECTION_REQUEST_SCOPE) return data;
  const safeData = { ...data };
  delete safeData.email;
  return safeData;
}

function uncertainDelivery(): ConnectionRequestEmailResult {
  return {
    delivered: false, emailResolved: true, error: 'Email delivery outcome unavailable; do not retry',
    retryable: false, deliveredMayHaveOccurred: true,
  };
}

/**
 * Commit a durable pair claim before transport; never lease a DB connection
 * across SMTP. Failed attempts remain in history and permit retry. Pending or
 * ambiguous attempts never expire automatically: SMTP has no idempotency key,
 * so reclaiming after a timeout/crash could send a second copy.
 */
interface ConnectionRequestEmailResult extends MailDeliverySafety {
  delivered: boolean;
  emailResolved: boolean;
  error?: string;
}

interface DeliveryParams {
  recipientDid: string;
  fromDid: unknown;
  notificationId: string;
  deliver: (email: string) => Promise<ConnectionRequestEmailResult>;
}
type AttemptEvidence = PreparedMechanicalAttestation;

function claimEmail(params: DeliveryParams, fromDid: string, attemptId: string, claimAttestation: AttemptEvidence) {
  return getClient().begin('isolation level read committed', async (tx) => {
    // JSON encoding keeps distinct pairs distinct even if a DID contains separators.
    const pairKey = JSON.stringify([CONNECTION_REQUEST_SCOPE, params.recipientDid, fromDid]);
    await tx.unsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [pairKey]);
    const [credential] = await tx.unsafe<{ value: string }[]>(`
      SELECT value FROM auth.credentials
      WHERE did = $1 AND type = 'email' AND verified_at IS NOT NULL
      ORDER BY verified_at DESC, id
      LIMIT 1
    `, [params.recipientDid]);
    if (!credential?.value) return null;
    const [blocked] = await tx.unsafe<{ state: string }[]>(`
      SELECT state FROM notify.email_attempts
      WHERE recipient_did = $1 AND from_did = $2
        AND (state IN ('pending', 'uncertain') OR (notification_id = $3 AND state = 'sent'))
      LIMIT 1
    `, [params.recipientDid, fromDid, params.notificationId]);
    if (blocked) return { blocked: blocked.state };
    const prior = await tx.unsafe(`
      SELECT 1 FROM notify.notifications
      WHERE recipient_did = $1 AND scope = $2 AND data->>'fromDid' = $3
        AND channels_sent @> ARRAY['email']::text[]
        AND created_at > clock_timestamp() - interval '24 hours'
      LIMIT 1
    `, [params.recipientDid, CONNECTION_REQUEST_SCOPE, fromDid]);
    if (prior.length) return null;
    await tx.unsafe(`
      INSERT INTO notify.email_attempts
        (id, notification_id, recipient_did, from_did, claim_attestation)
      VALUES ($1, $2, $3, $4, $5::jsonb)
    `, [attemptId, params.notificationId, params.recipientDid, fromDid, JSON.stringify(claimAttestation)]);
    return { email: credential.value };
  });
}

export async function deliverConnectionRequestEmail(params: DeliveryParams): Promise<ConnectionRequestEmailResult | null> {
  const { fromDid } = params;
  if (!params.recipientDid.startsWith('did:') || typeof fromDid !== 'string' || !fromDid.startsWith('did:')) return null;
  const attemptId = randomUUID();
  signerModule ??= import('@/src/lib/auth/emit-mechanical-attestation');
  const { prepareMechanicalAttestation } = await signerModule;
  const evidence = (state: string) => prepareMechanicalAttestation({
    subjectDid: params.recipientDid, type: 'notification.email.attempt',
    contextId: params.notificationId, contextType: 'notification',
    payload: { attemptId, notificationId: params.notificationId, fromDid, scope: CONNECTION_REQUEST_SCOPE, state },
  });
  // Signing may resolve the node identity; do it before borrowing a connection.
  const claim = await claimEmail(params, fromDid, attemptId, await evidence('pending'));
  if (!claim) return null;
  if ('blocked' in claim) return claim.blocked === 'sent' ? null : uncertainDelivery();

  let result: ConnectionRequestEmailResult;
  try {
    result = await params.deliver(claim.email);
  } catch {
    // A thrown transport error can occur after the provider accepted the mail.
    result = uncertainDelivery();
  }
  const state = deliveryState(result);
  try {
    const outcome = await evidence(state);
    await recordOutcome(params.notificationId, attemptId, result.delivered, state, outcome);
  } catch {
    // Retain the committed pending claim even if signing/the outcome commit fails.
    return uncertainDelivery();
  }
  return result;
}

function deliveryState(result: ConnectionRequestEmailResult) {
  if (result.delivered) return 'sent';
  return result.deliveredMayHaveOccurred || result.retryable === false ? 'uncertain' : 'failed';
}

function recordOutcome(notificationId: string, attemptId: string, delivered: boolean, state: string, outcome: AttemptEvidence) {
  return getClient().begin('isolation level read committed', async (tx) => {
    await tx.unsafe(`
      UPDATE notify.email_attempts
      SET state = $2, outcome_attestation = $3::jsonb, completed_at = clock_timestamp()
      WHERE id = $1 AND state = 'pending'
    `, [attemptId, state, JSON.stringify(outcome)]);
    if (delivered) {
      await tx.unsafe(`
        UPDATE notify.notifications
        SET channels_sent = array_append(COALESCE(channels_sent, ARRAY[]::text[]), 'email')
        WHERE id = $1 AND NOT COALESCE(channels_sent, ARRAY[]::text[]) @> ARRAY['email']::text[]
      `, [notificationId]);
    }
  });
}
