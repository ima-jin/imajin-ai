import { and, eq, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { inDatabaseLane } from '@imajin/db/server';
import { createLogger } from '@imajin/logger';
import { db, attestations, mailAuditOutbox } from '@/src/db';
import { createAttestationEntry } from '@/src/lib/auth/dfos';
import { forEachSequential } from '@/src/lib/async/sequential';
import { retryDelay } from '@/src/lib/async/retry-budget';

const log = createLogger('kernel');

/** No transport dependency: a retry can only publish an existing signed audit. */
async function chainMailAuditWork(id: string): Promise<boolean> {
  // Atomic, expiring lease; never hold a transaction across relay I/O.
  const [pending] = await db.update(mailAuditOutbox).set({
    nextAttemptAt: sql`clock_timestamp() + (
      LEAST(3600000, 120000 * power(2, LEAST(${mailAuditOutbox.attempts}, 5)))
      * (0.5 + random() * 0.5)) * interval '1 millisecond'`,
    attempts: sql`${mailAuditOutbox.attempts} + 1`,
  }).where(and(eq(mailAuditOutbox.id, id), isNotNull(mailAuditOutbox.deliveredAt),
    isNull(mailAuditOutbox.chainedAt), lt(mailAuditOutbox.attempts, 8),
    lte(mailAuditOutbox.nextAttemptAt, new Date()))).returning();
  if (!pending) return false;
  const row = { ...pending.attestation, issuedAt: new Date(pending.attestation.issuedAt) };
  await db.insert(attestations).values(row).onConflictDoNothing();
  const chained = await createAttestationEntry({
    issuer_did: row.issuerDid, subject_did: row.subjectDid, type: row.type,
    context_id: row.contextId, context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt,
  });
  await db.update(mailAuditOutbox).set({
    nextAttemptAt: new Date(Date.now() + retryDelay(pending.attempts)),
    ...(chained ? { chainedAt: new Date() } : {}),
  }).where(eq(mailAuditOutbox.id, id));
  log[chained ? 'info' : 'warn']({ event: chained ? 'mail.audit.chained' : 'mail.audit.pending', auditId: id },
    chained ? 'Mail audit chained' : 'Delivered mail remains unaudited; audit-only retry pending');
  return chained;
}
export const chainMailAudit = inDatabaseLane('mail-audit', chainMailAuditWork);
export const retryMailAudits = inDatabaseLane('mail-audit', retryMailAuditsWork);

async function retryMailAuditsWork(): Promise<{ attempted: number; chained: number }> {
  const pending = await db.select({ id: mailAuditOutbox.id }).from(mailAuditOutbox)
    .where(and(isNotNull(mailAuditOutbox.deliveredAt), isNull(mailAuditOutbox.chainedAt),
      lt(mailAuditOutbox.attempts, 8), lte(mailAuditOutbox.nextAttemptAt, new Date())))
    .orderBy(mailAuditOutbox.nextAttemptAt).limit(50);
  let chained = 0;
  await forEachSequential(pending, async row => {
    try {
      if (await chainMailAudit(row.id)) chained++;
    } catch {
      log.warn({ event: 'mail.audit.pending', auditId: row.id }, 'Mail audit retry failed; retained for next tick');
    }
  });
  return { attempted: pending.length, chained };
}
