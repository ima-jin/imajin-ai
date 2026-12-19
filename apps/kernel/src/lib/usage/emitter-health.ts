import { getClient } from '@imajin/db';
import type { UsageEmitter } from '@/src/db';
import { unregisteredSessionIds } from '@/src/lib/loops/spend';

export interface EmitterHealth {
  source: string;
  lastRowAt: string | null;
  rows7d: number;
  rows24h: number;
  /** Row-weighted share; rows without a session are unmatched. */
  joinRate7d: number | null;
  /** null means this source has no independent activity reader yet. */
  sourceActivity24h: number | null;
  lastError: { at: string; message: string } | null;
  health: 'red' | 'green' | 'idle' | 'unknown' | 'revoked';
  reasons: string[];
}

export interface EmitterEvidence {
  lastRowAt: string | null;
  rows24h: number;
  sessions: { sessionId: string | null; rows: number }[];
  sourceActivity24h: number | null;
  lastError: EmitterHealth['lastError'];
}

export interface EmitterHealthDeps {
  evidence(principal: string, source: string, now: Date): Promise<EmitterEvidence>;
  unregistered(principal: string, sessions: string[]): Promise<string[]>;
}

export function projectEmitterHealth(
  emitter: Pick<UsageEmitter, 'source' | 'status'>,
  evidence: EmitterEvidence,
  unregistered: Set<string>,
): EmitterHealth {
  const rows7d = evidence.sessions.reduce((sum, session) => sum + session.rows, 0);
  const joined = evidence.sessions.reduce((sum, session) =>
    sum + (session.sessionId && !unregistered.has(session.sessionId) ? session.rows : 0), 0);
  const joinRate7d = rows7d === 0 ? null : joined / rows7d;
  const reasons: string[] = [];
  if (evidence.rows24h === 0 && (evidence.sourceActivity24h ?? 0) > 0) reasons.push('No rows in 24h despite source activity');
  if (joinRate7d !== null && joinRate7d < 0.9) reasons.push('Less than 90% joined to loops over 7 days');
  let health: EmitterHealth['health'] = 'unknown';
  // Dormancy is intentional non-coverage, not a revocation or a failed meter.
  if (emitter.status === 'dormant') health = 'idle';
  else if (emitter.status !== 'active') health = 'revoked';
  else if (reasons.length > 0) health = 'red';
  else if (evidence.rows24h > 0) health = 'green';
  else if (evidence.sourceActivity24h === 0) health = 'idle';
  return {
    source: emitter.source, lastRowAt: evidence.lastRowAt, rows24h: evidence.rows24h,
    sourceActivity24h: evidence.sourceActivity24h, lastError: evidence.lastError,
    rows7d, joinRate7d, health, reasons: emitter.status === 'dormant' ? [] : reasons,
  };
}

/** Only existing kernel-observed activity, never a vendor billing/key-wide scan. */
async function readEvidence(principal: string, source: string, now: Date): Promise<EmitterEvidence> {
  const sql = getClient();
  const to = now.toISOString();
  const day = new Date(now.getTime() - 86_400_000).toISOString();
  const week = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const [row] = await sql`
    SELECT MAX(created_at) AS last_row_at,
      COUNT(*) FILTER (WHERE created_at >= ${day}::timestamptz)::int AS rows24h
    FROM usage.incurred
    WHERE principal_did = ${principal} AND source = ${source} AND created_at <= ${to}::timestamptz
  `;
  const sessions = await sql`
    SELECT session_id AS "sessionId", COUNT(*)::int AS rows FROM usage.incurred
    WHERE principal_did = ${principal} AND source = ${source}
      AND created_at >= ${week}::timestamptz AND created_at <= ${to}::timestamptz
    GROUP BY session_id
  `;
  let sourceActivity24h: number | null = null;
  if (source === 'adapter:warp') {
    const [activity] = await sql`
      SELECT COUNT(*)::int AS count FROM kernel.event_subscription_log
      WHERE subject_did = ${principal} AND event_type IN ('warp.agent.dispatched', 'warp.run.resumed')
        AND occurred_at >= ${day}::timestamptz AND occurred_at <= ${to}::timestamptz
    `;
    sourceActivity24h = Number(activity.count);
  }
  // Persisted logs supply failure evidence, never arbitrary exception text.
  const [error] = await sql`
    SELECT created_at FROM registry.logs
    WHERE created_at >= ${week}::timestamptz AND created_at <= ${to}::timestamptz
      AND level IN ('warn', 'error') AND source = 'app'
      AND (
        (metadata->>'source' = ${source} AND metadata->>'principalDid' = ${principal})
        OR (${source} = 'adapter:warp'
          AND message IN ('Warp lifecycle usage observation unavailable; next sweep will retry',
                          'Warp incurred meter unavailable; lifecycle replay will retry',
                          'Warp lifecycle usage roots unavailable; next sweep will retry',
                          'Warp terminal usage replay unavailable; next sweep will retry')
          AND (metadata->>'principalDid' = ${principal}
            OR (metadata->>'principalDid' IS NULL
              AND message IN ('Warp lifecycle usage roots unavailable; next sweep will retry',
                              'Warp terminal usage replay unavailable; next sweep will retry'))))
      )
    ORDER BY created_at DESC LIMIT 1
  `;
  return {
    lastRowAt: row.last_row_at ? new Date(row.last_row_at).toISOString() : null,
    rows24h: Number(row.rows24h),
    sessions: sessions as unknown as EmitterEvidence['sessions'],
    sourceActivity24h,
    lastError: error ? { at: new Date(error.created_at).toISOString(), message: 'Sweep or ingest failed (see operator logs)' } : null,
  };
}

export const defaultEmitterHealthDeps: EmitterHealthDeps = { evidence: readEvidence, unregistered: unregisteredSessionIds };

/** The same projection powers owner GET and the operator Spend lane. */
export async function readEmitterHealth(
  principal: string,
  emitters: Pick<UsageEmitter, 'source' | 'status'>[],
  deps: EmitterHealthDeps = defaultEmitterHealthDeps,
  now: Date = new Date(),
): Promise<EmitterHealth[]> {
  const evidence = await Promise.all(emitters.map(emitter => deps.evidence(principal, emitter.source, now)));
  const sessions = [...new Set(evidence.flatMap(item => item.sessions.flatMap(session => session.sessionId ? [session.sessionId] : [])))];
  const unregistered = new Set(await deps.unregistered(principal, sessions));
  return emitters.map((emitter, i) => projectEmitterHealth(emitter, evidence[i], unregistered));
}
