/**
 * Counterparty credit totals, NOT our run meter.
 * https://docs.warp.dev/enterprise/enterprise-features/analytics-api/
 * Requires enterprise reporting enabled and a personal enterprise-admin key.
 * Empty/malformed reporting is not evidence of zero charges.
 */
import { readWarpCreditRate } from '../warp-credit-rate';
import { fetchBillingJson } from './http';
import { statementAmount, statementDay } from './statement-periods';
import type { BilledUsageReader } from './types';

interface WarpSummary {
  period_list: string[];
  data: {
    local: { total_credits_spent: number[] };
    cloud: { total_credits_spent: number[] };
  };
}

export function createWarpBilledUsageReader(opts: { adminApiKey: string; fetchImpl?: typeof fetch }): BilledUsageReader {
  return {
    provider: 'warp',
    async fetch(period, granularity) {
      if (granularity !== 'day') throw new Error('Warp statements require daily buckets');
      const response = await fetchBillingJson<WarpSummary>({
        providerId: 'warp', providerLabel: 'Warp',
        baseUrl: 'https://app.warp.dev/api/v1/enterprises/analytics', path: '/summary',
        params: { start_date: period.start.toISOString(), end_date: period.end.toISOString(), group_by_period: 'day' },
        headers: { Authorization: `Bearer ${opts.adminApiKey}` }, fetchImpl: opts.fetchImpl ?? fetch,
      });
      const dates = response.period_list;
      const local = response.data?.local?.total_credits_spent;
      const cloud = response.data?.cloud?.total_credits_spent;
      if (!Array.isArray(dates) || !Array.isArray(local) || !Array.isArray(cloud)
        || dates.length !== local.length || dates.length !== cloud.length || new Set(dates).size !== dates.length) {
        throw new Error('Invalid Warp statement');
      }
      const creditRate = await readWarpCreditRate();
      return dates.map((date, index) => {
        const localCredits = statementAmount(local[index]);
        const cloudCredits = statementAmount(cloud[index]);
        const credits = statementAmount(localCredits + cloudCredits);
        return {
          period: statementDay(date, 0, period),
          model: null, tokensIn: null, tokensOut: null,
          billedUsd: statementAmount(credits * creditRate.usd / creditRate.credits),
          raw: { date, localCredits, cloudCredits, credits, creditRate, endpoint: 'enterprises/analytics/summary' },
        };
      });
    },
  };
}
