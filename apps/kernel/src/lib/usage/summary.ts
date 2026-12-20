/**
 * `GET /usage/api/summary` read model (#2030).
 *
 * Combines three existing reads — never a new table — for one
 * (principal, window): `usage.incurred` (OUR meter), `usage.billed` (the
 * COUNTERPARTY'S STATEMENT), and the most recent `usage.rollup` attestation
 * (`lib/usage/rollup.ts`) whose signing fell inside the window. Drift is not
 * recomputed here — it delegates to `lib/usage/reconciliation.ts` so the
 * two routes can never disagree about what "drift" means for the same
 * window (#2030 acceptance criterion).
 */
import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { db, usageIncurred, usageBilled, attestations } from '@/src/db';
import { readReconciliation } from './reconciliation';
import { buildUsageBudget, buildCostReport, type BudgetQuery, type MeterRow, type UsageBudgetResult, type CostReportQuery } from './budget';

/** All-time OUR-meter totals for the selected owner's instances, never vendor bills. */
export async function readInstanceSpend(ownerDid: string, agentDids: string[]) {
  if (agentDids.length === 0) return new Map<string, { usd: number | null; unpriced: number }>();
  const rows = await db.select({
    agentDid: usageIncurred.agentDid,
    usd: sql<string | null>`SUM(${usageIncurred.costUsd})`,
    unpriced: sql<string>`COUNT(*) FILTER (WHERE ${usageIncurred.costUsd} IS NULL)`,
  }).from(usageIncurred).where(and(
    eq(usageIncurred.principalDid, ownerDid), inArray(usageIncurred.agentDid, agentDids),
  )).groupBy(usageIncurred.agentDid);
  return new Map(rows.map(row => [row.agentDid!, {
    usd: row.usd === null ? null : Number(row.usd), unpriced: Number(row.unpriced),
  }]));
}

export interface UsageSummaryQuery {
  principalDid: string;
  from: Date;
  to: Date;
  windowLabel: string;
  budget?: BudgetQuery;
  costReport?: CostReportQuery;
}

/** Keep quantities separate by source/resource/unit, including zero-dollar work. */
function sumQuantities(rows: IncurredRow[]): UsageQuantity[] {
  const totals = new Map<string, UsageQuantity>();
  for (const row of rows) {
    if (!row.source || !row.resource || !row.unit || row.quantity == null) continue;
    const quantity = Number(row.quantity);
    if (!Number.isFinite(quantity) || quantity < 0) continue;
    const key = JSON.stringify([row.source, row.resource, row.unit]);
    const current = totals.get(key);
    totals.set(key, {
      source: row.source, resource: row.resource, unit: row.unit,
      quantity: (current?.quantity ?? 0) + quantity,
    });
  }
  return [...totals.values()].sort((a, b) =>
    a.source.localeCompare(b.source) || a.resource.localeCompare(b.resource) || a.unit.localeCompare(b.unit));
}

export interface UsageSummaryResult {
  did: string;
  window: string;
  incurred: { total: number; byProvider: Record<string, number>; bySpeaker: Record<string, number>; quantities: UsageQuantity[] };
  billed: { total: number; byVendor: Record<string, number>; bySource: Record<string, number> };
  drift: number;
  rollup: { attestationId: string; signedAt: string } | null;
  currency: string;
  budget?: UsageBudgetResult;
  costReport?: ReturnType<typeof buildCostReport>;
}

function toNumber(value: string | number | null): number {
  return value === null || value === undefined ? 0 : Number(value);
}

export interface UsageQuantity {
  source: string;
  resource: string;
  unit: string;
  quantity: number;
}

interface IncurredRow {
  provider: string;
  costUsd: string | null;
  speakerDid?: string | null;
  source?: string | null;
  resource?: string | null;
  unit?: string | null;
  quantity?: string | null;
}

async function readIncurredByProvider(principalDid: string, from: Date, to: Date): Promise<IncurredRow[]> {
  return await db
    .select({
      provider: usageIncurred.provider,
      speakerDid: usageIncurred.speakerDid,
      costUsd: sql<string | null>`SUM(${usageIncurred.costUsd})`,
      source: usageIncurred.source,
      resource: usageIncurred.resource,
      unit: usageIncurred.unit,
      quantity: sql<string | null>`SUM(CASE WHEN ${usageIncurred.status} = 'error' THEN NULL ELSE ${usageIncurred.quantity} END)`,
    })
    .from(usageIncurred)
    .where(and(eq(usageIncurred.principalDid, principalDid), gte(usageIncurred.createdAt, from), lt(usageIncurred.createdAt, to)))
    .groupBy(usageIncurred.provider, usageIncurred.speakerDid, usageIncurred.source, usageIncurred.resource, usageIncurred.unit);
}

interface BilledRow {
  provider: string;
  source: string;
  granularity: string;
  billedUsd: string | null;
}

async function readBilledByProviderAndSource(principalDid: string, from: Date, to: Date): Promise<BilledRow[]> {
  return await db
    .select({
      provider: usageBilled.provider,
      source: usageBilled.source,
      granularity: usageBilled.granularity,
      billedUsd: sql<string | null>`SUM(${usageBilled.billedUsd})`,
    })
    .from(usageBilled)
    .where(and(eq(usageBilled.principalDid, principalDid), gte(usageBilled.periodStart, from), lt(usageBilled.periodStart, to)))
    .groupBy(usageBilled.provider, usageBilled.source, usageBilled.granularity);
}

/** Independent OUR-meter view, excluding failed attempts but retaining unpriced rows. */
async function readMeterRows(principalDid: string, from: Date, to: Date): Promise<MeterRow[]> {
  return await db
    .select({
      provider: usageIncurred.provider,
      costUsd: usageIncurred.costUsd,
      createdAt: usageIncurred.createdAt,
      status: usageIncurred.status,
    })
    .from(usageIncurred)
    .where(and(
      eq(usageIncurred.principalDid, principalDid), gte(usageIncurred.createdAt, from), lt(usageIncurred.createdAt, to),
      or(isNull(usageIncurred.status), ne(usageIncurred.status, 'error')),
    ));
}

interface RollupPointer {
  attestationId: string;
  signedAt: string;
}

async function readLatestRollup(principalDid: string, from: Date, to: Date): Promise<RollupPointer | null> {
  const [row] = await db
    .select({ id: attestations.id, issuedAt: attestations.issuedAt })
    .from(attestations)
    .where(
      and(
        eq(attestations.type, 'usage.rollup'),
        eq(attestations.subjectDid, principalDid),
        isNull(attestations.revokedAt),
        gte(attestations.issuedAt, from),
        lt(attestations.issuedAt, to),
      ),
    )
    .orderBy(desc(attestations.issuedAt))
    .limit(1);

  if (!row) return null;
  return { attestationId: row.id, signedAt: row.issuedAt.toISOString() };
}

/** Read the full summary for one (principal, window). */
export async function readUsageSummary(query: UsageSummaryQuery): Promise<UsageSummaryResult> {
  const { principalDid, from, to, windowLabel } = query;

  const [incurredRows, billedRows, reconciliation, rollup, budgetRows, reportRows] = await Promise.all([
    readIncurredByProvider(principalDid, from, to),
    readBilledByProviderAndSource(principalDid, from, to),
    readReconciliation({ principalDid, from, to }),
    readLatestRollup(principalDid, from, to),
    query.budget ? readMeterRows(principalDid, query.budget.since, query.budget.now) : Promise.resolve([]),
    query.costReport ? readMeterRows(principalDid, query.costReport.from, new Date(Math.min(query.costReport.to.getTime(), query.costReport.asOf.getTime()))) : Promise.resolve([]),
  ]);

  const byProvider: Record<string, number> = {};
  const bySpeaker: Record<string, number> = {};
  let incurredTotal = 0;
  for (const row of incurredRows) {
    const amount = toNumber(row.costUsd);
    byProvider[row.provider] = (byProvider[row.provider] ?? 0) + amount;
    incurredTotal += amount;
    if (row.speakerDid) bySpeaker[row.speakerDid] = (bySpeaker[row.speakerDid] ?? 0) + amount;
  }

  const byVendor: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  let billedTotal = 0;
  for (const row of billedRows) {
    // Legacy billed API day buckets only; month-to-date buckets overlap.
    if (row.source === 'api' && row.granularity !== 'day') continue;
    const amount = toNumber(row.billedUsd);
    byVendor[row.provider] = (byVendor[row.provider] ?? 0) + amount;
    bySource[row.source] = (bySource[row.source] ?? 0) + amount;
    billedTotal += amount;
  }

  const drift = reconciliation.reduce((sum, row) => sum + (row.driftUsd ?? 0), 0);

  return {
    did: principalDid,
    window: windowLabel,
    incurred: { total: incurredTotal, byProvider, bySpeaker, quantities: sumQuantities(incurredRows) },
    billed: { total: billedTotal, byVendor, bySource },
    drift,
    rollup,
    // USD-only (packages/money FX, #1950, is out of scope) — every figure
    // above is already summed from USD-denominated columns.
    currency: 'USD',
    ...(query.budget ? { budget: buildUsageBudget(query.budget, budgetRows) } : {}),
    ...(query.costReport ? { costReport: buildCostReport(query.costReport, reportRows) } : {}),
  };
}
