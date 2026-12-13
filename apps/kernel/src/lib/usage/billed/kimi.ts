/**
 * Kimi global/USD Admin API: billing:read, milli-cent (USD / 100000).
 * https://platform.kimi.ai/docs/admin-api/billing-daily-bills
 * Outer total_fee includes non-token charges omitted by model_details.
 * Never substitute balance deltas or inferred token prices for billed amounts.
 */
import { fetchBillingJson } from './http';
import { forEachPage } from '@/src/lib/async/sequential';
import { KIMI_OFFSET_MS, statementAmount, statementDay } from './statement-periods';
import type { BilledLine, BilledUsageReader } from './types';

interface DailyBill { date: string; total_fee: number }
interface DailyBills { data: DailyBill[]; has_more: boolean; next: string | null }

export function createKimiBilledUsageReader(opts: { adminApiKey: string; fetchImpl?: typeof fetch }): BilledUsageReader {
  return {
    provider: 'kimi',
    async fetch(period, granularity) {
      if (granularity !== 'day') throw new Error('Kimi statements require daily buckets');
      const lines: BilledLine[] = [];
      const cursors = new Set<string>();
      const dates = new Set<string>();
      await forEachPage(
        (cursor): Promise<DailyBills> => fetchBillingJson({
          providerId: 'kimi', providerLabel: 'Kimi',
          baseUrl: 'https://api.moonshot.ai/v1/admin/organizations/billings', path: '/daily_bills',
          params: { start: String(period.start.getTime()), end: String(period.end.getTime()), limit: '1000', ...(cursor ? { cursor } : {}) },
          headers: { Authorization: `Bearer ${opts.adminApiKey}` }, fetchImpl: opts.fetchImpl ?? fetch,
        }),
        (page) => {
          if (!page.has_more) return undefined;
          if (typeof page.next !== 'string' || !page.next || cursors.has(page.next)) throw new Error('Invalid Kimi statement cursor');
          cursors.add(page.next);
          return page.next;
        },
        (page) => {
          if (!Array.isArray(page.data) || typeof page.has_more !== 'boolean') throw new Error('Invalid Kimi statement');
          for (const bill of page.data) {
            if (dates.has(bill.date)) throw new Error('Duplicate Kimi statement day');
            dates.add(bill.date);
            const fee = statementAmount(bill.total_fee);
            if (!Number.isSafeInteger(fee)) throw new Error('Invalid Kimi milli-cent amount');
            lines.push({
              period: statementDay(bill.date, KIMI_OFFSET_MS, period),
              model: null, tokensIn: null, tokensOut: null,
              billedUsd: fee / 100_000, raw: bill,
            });
          }
        },
      );
      return lines;
    },
  };
}
