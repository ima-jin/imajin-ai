import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { canonicalize, crypto } from '@imajin/auth';
import { db, attestations, identities } from '@/src/db';
import { listServiceOf } from '@/src/lib/auth/agent-service';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { connectionUnavailable } from './member-connection-gate';
import type { AppUpstreamCall, UpstreamIntent } from './app-upstream-policy';

const MAX_INTENT_LIFETIME_MS = 300_000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// Nonces are single-use per signer, including across apps, replicas and restarts.
const admissionId = (intent: UpstreamIntent) =>
  `upstream_intent_${digest(canonicalize([intent.signerDid, intent.nonce]))}`;

function assertFresh(intent: UpstreamIntent) {
  const remaining = intent.expiresAt - Date.now();
  if (remaining <= 0 || remaining > MAX_INTENT_LIFETIME_MS) throw connectionUnavailable();
}

/** Existing canonical JSON + Ed25519 primitives; never accept a caller-supplied key. */
export async function verifyUpstreamIntent(appDid: string, call: AppUpstreamCall, required: boolean) {
  const intent = call.intent;
  if (!intent) {
    if (required) throw connectionUnavailable();
    return;
  }
  assertFresh(intent);
  if (intent.appDid !== appDid || intent.memberDid !== call.memberDid
    || intent.upstreamId !== call.upstreamId || intent.method !== call.method
    || intent.path !== call.path || intent.bodyHash !== digest(call.body ?? '')
    || canonicalize(intent.query ?? {}) !== canonicalize(call.query ?? {})
    || canonicalize(intent.headers ?? {}) !== canonicalize(call.headers ?? {})) {
    throw connectionUnavailable();
  }
  const [signer] = await db.select({ publicKey: identities.publicKey }).from(identities)
    .where(and(eq(identities.id, intent.signerDid), isNull(identities.suspendedAt))).limit(1);
  const { signature, ...payload } = intent;
  if (!signer || !crypto.verifySync(signature, canonicalize(payload), signer.publicKey)) {
    throw connectionUnavailable();
  }
  if (intent.signerDid !== call.memberDid && !(await listServiceOf(intent.signerDid)).includes(call.memberDid)) {
    throw connectionUnavailable();
  }
  const [used] = await db.select({ id: attestations.id }).from(attestations)
    .where(eq(attestations.id, admissionId(intent))).limit(1);
  if (used) throw connectionUnavailable();
  return intent;
}

/**
 * Claim only after connection/policy/custody authorization, before network I/O.
 * The existing attestation PK arbitrates races; no cache, new table or deletion.
 * A crash after admission consumes the nonce: retries must use a new intent.
 */
export async function admitUpstreamIntent(intent: UpstreamIntent, orgContextDid: string | null) {
  assertFresh(intent);
  const record = await prepareMechanicalAttestation({
    subjectDid: intent.memberDid, type: 'connector.external-mcp',
    contextId: intent.memberDid, contextType: 'external-mcp',
    payload: {
      action: 'call-admitted', signerDid: intent.signerDid, memberDid: intent.memberDid,
      appDid: intent.appDid, orgContextDid, upstreamId: intent.upstreamId,
      intentHash: digest(canonicalize(intent)),
    },
  }, admissionId(intent));
  return db.transaction(async tx => {
    assertFresh(intent);
    const [claimed] = await tx.insert(attestations).values(record).onConflictDoNothing({
      target: attestations.id,
    }).returning({ id: attestations.id });
    if (!claimed) throw connectionUnavailable();
  });
}
