/**
 * Simple sliding-window in-memory rate limiter.
 * Callers must namespace keys per route or limiter, never use a bare client IP.
 * Safe for single-process Next.js. Per-worker in multi-worker setups (acceptable).
 */

interface RateLimitEntry {
  timestamps: number[];
  retainUntil: number;
}

const store = new Map<string, RateLimitEntry>();
let lastGlobalCleanup = Date.now();

function pruneStore(now: number) {
  if (now - lastGlobalCleanup < 60_000) return;
  store.forEach((entry, key) => {
    if (now >= entry.retainUntil) {
      store.delete(key);
    }
  });
  lastGlobalCleanup = now;
}

export function rateLimit(
  key: string,
  limit: number,
  windowMs: number
): { limited: boolean; retryAfter: number } {
  const now = Date.now();
  pruneStore(now);

  const windowStart = now - windowMs;
  const entry = store.get(key) ?? { timestamps: [], retainUntil: now };

  entry.timestamps = entry.timestamps.filter((t) => t > windowStart);
  // Cleanup must not erase a still-live long window (e.g. hourly warnings).
  entry.retainUntil = Math.max(entry.retainUntil, now + Math.max(120_000, windowMs));

  if (entry.timestamps.length >= limit) {
    const oldest = entry.timestamps[0];
    const retryAfter = Math.ceil((oldest + windowMs - now) / 1000);
    store.set(key, entry);
    return { limited: true, retryAfter: Math.max(1, retryAfter) };
  }

  entry.timestamps.push(now);
  store.set(key, entry);
  return { limited: false, retryAfter: 0 };
}

export function getClientIP(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return '127.0.0.1';
}
