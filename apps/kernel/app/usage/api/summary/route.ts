/**
 * GET /usage/api/summary?did=&window= (#2030)
 *
 * Read model over the existing ledger — no new tables: `usage.incurred`
 * (our meter), `usage.billed` (the counterparty's statement), the drift
 * between them (`lib/usage/reconciliation.ts`), and the most recent
 * `usage.rollup` attestation signed inside the window.
 *
 * Auth: `resolveEffectiveDid` preserves personal/acting-org sessions and
 * delegated principals. Scoped app-service callers may read their own DID.
 * `did` defaults to that effective DID; any different DID is Forbidden.
 *
 * `window` (optional): `YYYY-MM` (a calendar month) or
 * `YYYY-MM-DD..YYYY-MM-DD` (an inclusive date range), both UTC. Defaults to
 * the current UTC month.
 */
import { NextRequest, NextResponse } from 'next/server';
import { resolveEffectiveDid } from '@imajin/auth';
import { corsHeaders, corsOptions } from '@/src/lib/kernel/cors';
import { createLogger } from '@imajin/logger';
import { readUsageSummary } from '@/src/lib/usage/summary';
import { parseUsageWindow } from '@/src/lib/usage/window';
import { parseBudgetQuery, parseCostReportQuery } from '@/src/lib/usage/budget';

const log = createLogger('kernel');

export const dynamic = 'force-dynamic';

export function OPTIONS(request: NextRequest) {
  return corsOptions(request);
}

export async function GET(request: NextRequest) {
  const cors = corsHeaders(request);

  const authResult = await resolveEffectiveDid(request, {
    scope: 'infer:usage-read', service: 'usage', allowServiceIdentity: true,
  });
  if (!authResult.ok) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status, headers: cors });
  }
  const effectiveDid = authResult.effectiveDid;

  const { searchParams } = new URL(request.url);
  const did = searchParams.get('did') ?? effectiveDid;

  if (did !== effectiveDid) {
    return NextResponse.json(
      { error: 'Forbidden - can only access your own usage summary' },
      { status: 403, headers: cors },
    );
  }

  const window = parseUsageWindow(searchParams.get('window'));
  if (!window) {
    return NextResponse.json(
      { error: 'window must be YYYY-MM or YYYY-MM-DD..YYYY-MM-DD' },
      { status: 400, headers: cors },
    );
  }

  const now = new Date();
  const budget = parseBudgetQuery(searchParams, now);
  if (budget === null) {
    return NextResponse.json(
      { error: 'budgetSince and budgetCap must be paired: a past ISO timestamp with timezone and a positive USD amount (e.g. 4000USD, at most two decimal places)' },
      { status: 400, headers: cors },
    );
  }

  const costReport = parseCostReportQuery(searchParams, now);
  if (costReport === null) {
    return NextResponse.json(
      { error: 'from and to must be paired YYYY-MM-DD dates or ISO timestamps with timezone, with from < to' },
      { status: 400, headers: cors },
    );
  }

  try {
    const summary = await readUsageSummary({
      principalDid: did,
      from: window.from,
      to: window.to,
      windowLabel: window.label,
      ...(budget ? { budget } : {}),
      ...(costReport ? { costReport } : {}),
    });
    return NextResponse.json(summary, { headers: { ...cors, 'Cache-Control': 'no-store' } });
  } catch (err) {
    log.error({ did, errorType: err instanceof Error ? err.name : typeof err }, 'usage summary query failed');
    return NextResponse.json({ error: 'Usage summary unavailable' }, { status: 500, headers: cors });
  }
}
