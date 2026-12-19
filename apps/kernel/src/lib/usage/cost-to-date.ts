import { and, asc, eq, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { db, attestations, usageBilled } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { getNodeDid } from '@/src/lib/kernel/node-identity';

export interface CostRollup {
  id: string;
  contextId: string | null;
  payload: unknown;
}

// Resource strings are emitter-controlled. Unknown labels must not become public keys.
const PUBLIC_PROVIDERS = new Set([
  'anthropic', 'openai', 'xai', 'google', 'gemini', 'moonshot', 'kimi',
  'warp', 'local', 'ollama', 'deepseek', 'mistral', 'groq', 'fireworks',
]);

function dailyPayload(row: CostRollup, did: string, now: Date) {
  const payload = row.payload as {
    windowStart?: string; windowEnd?: string; totalCostEstimateUsd?: number;
    breakdown?: { resource: string; costEstimateUsd: number }[];
  } | null;
  const start = Date.parse(payload?.windowStart ?? '');
  const end = Date.parse(payload?.windowEnd ?? '');
  const total = payload?.totalCostEstimateUsd;
  if (!payload || !Number.isFinite(start) || !Number.isFinite(end)
    || start % 86_400_000 !== 0 || end - start !== 86_400_000 || end > now.getTime()
    || row.contextId !== `usage-rollup:${did}:${new Date(start).toISOString().slice(0, 10)}`
    || typeof total !== 'number' || !Number.isFinite(total) || total < 0
    || !Array.isArray(payload.breakdown)) {
    throw new Error('Invalid daily rollup');
  }
  return { start, end, total, breakdown: payload.breakdown };
}

/** Input is ordered by issuedAt/id: the newest copy of a raced daily context wins. */
export function sumDailyRollups(rows: CostRollup[], did: string, now: Date) {
  const days = new Map<string, { row: CostRollup; day: ReturnType<typeof dailyPayload> }>();
  for (const row of rows) {
    const day = dailyPayload(row, did, now);
    days.set(row.contextId!, { row, day });
  }
  if (days.size === 0) return null;
  const ordered = [...days.values()].sort((a, b) => a.day.start - b.day.start);
  let total = 0;
  const providers = new Map<string, number>();
  for (const { day } of ordered) {
    total += day.total;
    let breakdownTotal = 0;
    for (const part of day.breakdown) {
      if (typeof part.resource !== 'string' || typeof part.costEstimateUsd !== 'number'
        || !Number.isFinite(part.costEstimateUsd) || part.costEstimateUsd < 0) {
        throw new Error('Invalid rollup breakdown');
      }
      // Only provider-level disclosure; never return resource/model/source strings.
      const label = /^model:([^/]+)\/.+$/.exec(part.resource)?.[1] ?? '';
      const provider = PUBLIC_PROVIDERS.has(label) ? label : 'other';
      providers.set(provider, (providers.get(provider) ?? 0) + part.costEstimateUsd);
      breakdownTotal += part.costEstimateUsd;
    }
    if (Math.abs(breakdownTotal - day.total) > Math.max(1, day.total) * 1e-10) {
      throw new Error('Rollup total does not match breakdown');
    }
  }
  if (!Number.isFinite(total)) throw new Error('Rollup total overflow');
  return {
    currency: 'USD' as const,
    basis: 'daily-rollups' as const,
    from: new Date(ordered[0].day.start).toISOString(),
    asOf: new Date(ordered.at(-1)!.day.end).toISOString(),
    incurred: { total, byProvider: Object.fromEntries(providers) },
    rollupAttestationIds: ordered.map(({ row }) => row.id),
  };
}

export async function readCostToDate(did: string, now = new Date()) {
  const nodeDid = await getNodeDid();
  if (!nodeDid) throw new Error('Node identity unavailable');
  const rows = await db.select({
    id: attestations.id, contextId: attestations.contextId, payload: attestations.payload,
  }).from(attestations).where(and(
    eq(attestations.type, 'usage.rollup'), eq(attestations.subjectDid, did),
    eq(attestations.issuerDid, nodeDid), isNull(attestations.revokedAt),
  )).orderBy(asc(attestations.issuedAt), asc(attestations.id));
  const aggregate = sumDailyRollups(rows, did, now);
  if (!aggregate) return null;
  // Separate counterparty statement, never added to the incurred rollup total.
  // API month-to-date buckets overlap day buckets; match the summary's day-only rule.
  const [billed] = await db.select({
    total: sql<string | null>`SUM(${usageBilled.billedUsd})`,
  }).from(usageBilled).where(and(
    eq(usageBilled.principalDid, did), eq(usageBilled.currency, 'USD'),
    lte(usageBilled.periodEnd, new Date(aggregate.asOf)),
    or(ne(usageBilled.source, 'api'), eq(usageBilled.granularity, 'day')),
  ));
  const billedTotal = billed?.total == null ? null : Number(billed.total);
  if (billedTotal !== null && (!Number.isFinite(billedTotal) || billedTotal < 0)) {
    throw new Error('Invalid billed total');
  }
  const signed = await prepareMechanicalAttestation({
    subjectDid: did, type: 'usage.cost-to-date',
    contextId: `usage-cost-to-date:${did}`, contextType: 'usage.cost-to-date',
    payload: { ...aggregate, billed: { total: billedTotal }, attestationClass: 'system' },
  });
  // Explicit allowlist: no private row fields or signing credentials can escape.
  return {
    type: signed.type, issuerDid: signed.issuerDid, subjectDid: signed.subjectDid,
    contextId: signed.contextId, contextType: signed.contextType,
    payload: signed.payload, issuedAtMs: signed.issuedAt.getTime(), signature: signed.signature,
  };
}
