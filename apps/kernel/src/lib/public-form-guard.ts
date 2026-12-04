import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { issueFormToken, verifyFormGuard, type FormEvidence } from '@imajin/config';
import { db } from '@/src/db';

function formSecret(): string {
  // Reuse a server-only, deployment-stable key. Never fall back to a public/dev key.
  const secret = process.env.AUTH_PRIVATE_KEY;
  if (!secret || secret.length < 32) throw new Error('Form signing key unavailable');
  return secret;
}
export function renderFormToken(scope: string) {
  return issueFormToken(scope, formSecret());
}

/** One atomic UPSERT locks both counters in a stable order; no read/count/write race. */
export async function consumeFormBurst(domain: string): Promise<boolean> {
  const domainKey = `domain:${createHash('sha256').update(domain).digest('hex')}`;
  const rows = await db.execute<{ key: string; attempts: number }>(sql`
    INSERT INTO www.form_burst_buckets (key, attempts, started_at)
    VALUES ('global', 1, now()), (${domainKey}, 1, now())
    ON CONFLICT (key) DO UPDATE SET
      attempts = CASE WHEN www.form_burst_buckets.started_at <= now() - interval '10 minutes'
        THEN 1 ELSE LEAST(www.form_burst_buckets.attempts + 1, 1000000) END,
      started_at = CASE WHEN www.form_burst_buckets.started_at <= now() - interval '10 minutes'
        THEN now() ELSE www.form_burst_buckets.started_at END
    RETURNING key, attempts
  `);
  return rows.every(row => Number(row.attempts) <= (row.key === 'global' ? 100 : 10));
}

export function guardPublicForm(scope: string, evidence: FormEvidence, email?: string) {
  return verifyFormGuard(evidence, { scope, email, secret: formSecret(), consumeBurst: consumeFormBurst });
}
