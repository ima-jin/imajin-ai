import type { BilledPeriod } from './types';

const DAY_MS = 86_400_000;
export const KIMI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** Preserve actual UTC instants; Moonshot's natural billing day is UTC+8. */
export function statementDay(date: string, offsetMs: number, requested: BilledPeriod): BilledPeriod {
  const midnight = new Date(`${date}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(midnight.getTime())
    || midnight.toISOString().slice(0, 10) !== date) throw new Error('Invalid statement date');
  const start = new Date(midnight.getTime() - offsetMs);
  const end = new Date(start.getTime() + DAY_MS);
  if (start < requested.start || end > requested.end) throw new Error('Statement bucket outside requested period');
  return { start, end };
}

/** Settled yesterday and every day of the last complete vendor-calendar month. */
export function settledStatementWindows(now: Date, offsetMs = 0): BilledPeriod[] {
  const localNow = new Date(now.getTime() + offsetMs);
  const year = localNow.getUTCFullYear();
  const month = localNow.getUTCMonth();
  const today = Date.UTC(year, month, localNow.getUTCDate()) - offsetMs;
  return [
    { start: new Date(today - DAY_MS), end: new Date(today) },
    { start: new Date(Date.UTC(year, month - 1, 1) - offsetMs), end: new Date(Date.UTC(year, month, 1) - offsetMs) },
  ];
}

export function statementAmount(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1e12) {
    throw new Error('Invalid statement amount');
  }
  return value;
}

/** Day T becomes available at 07:00 UTC+8 on T+1, including month rollover. */
export function settledKimiStatementWindows(now: Date): BilledPeriod[] {
  return settledStatementWindows(new Date(now.getTime() - 7 * 60 * 60 * 1000), KIMI_OFFSET_MS);
}
