import { getClient } from '@imajin/db';

export const WARP_CREDIT_RATE_CONFIG = 'usage.warp.credit-rate';
const DEFAULT_RATE = { usd: 100, credits: 6500 };

export interface WarpCreditRate { usd: number; credits: number }

/** Shared by our incurred meter and the counterparty's credit statement. */
export async function readWarpCreditRate(): Promise<WarpCreditRate> {
  const sql = getClient();
  const [row] = await sql`SELECT value FROM registry.node_config WHERE key = ${WARP_CREDIT_RATE_CONFIG}`;
  const value = row?.value ?? DEFAULT_RATE;
  if (typeof value !== 'object' || !value || Array.isArray(value)) throw new Error('Warp meter unavailable');
  const rate = value as WarpCreditRate;
  if (!Number.isFinite(rate.usd) || rate.usd <= 0 || !Number.isFinite(rate.credits) || rate.credits <= 0) {
    throw new Error('Warp meter unavailable');
  }
  return { usd: rate.usd, credits: rate.credits };
}
