/** Process-lifetime circuit budget. Exhaustion is retained until operator restart. */
export class RetryBudget {
  private readonly failures = new Map<string, { attempts: number; nextAt: number }>();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
    private readonly maxEntries = 10_000,
  ) {}

  async run(key: string, work: () => Promise<boolean>): Promise<boolean> {
    const failure = this.failures.get(key);
    if (failure && (failure.attempts >= 8 || this.now() < failure.nextAt)) return false;
    if (!failure && this.failures.size >= this.maxEntries) return false;
    // Claim synchronously, so overlapping ticks cannot both retry the same item.
    const attempts = (failure?.attempts ?? 0) + 1;
    this.failures.set(key, { attempts, nextAt: Number.POSITIVE_INFINITY });
    let ok = false;
    try {
      ok = await work();
      return ok;
    } finally {
      if (ok) this.failures.delete(key);
      else this.failures.set(key, { attempts, nextAt: this.now() + retryDelay(attempts, this.random) });
    }
  }
}

export function retryDelay(attempts: number, random: () => number = Math.random): number {
  return Math.round(Math.min(3_600_000, 60_000 * 2 ** Math.min(6, Math.max(0, attempts - 1))) * (0.5 + random() * 0.5));
}
