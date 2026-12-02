import { connectionSlot } from '@/src/lib/kernel/connection-slots';

const PREFIX = 'did:imajin:github-pat:';

/** A resource selector, not a permission list. GitHub alone interprets PAT permissions. */
export function patBinding(audience: unknown): { label: string; targetDid: string } | null {
  if (!audience || typeof audience !== 'object') return null;
  const value = audience as { type?: unknown; values?: unknown };
  if (value.type !== 'dids' || !Array.isArray(value.values) || value.values.length !== 1) return null;
  const targetDid: unknown = value.values[0];
  if (typeof targetDid !== 'string' || !targetDid.startsWith(PREFIX)) return null;
  try {
    return { label: connectionSlot(targetDid.slice(PREFIX.length)), targetDid };
  } catch {
    return null;
  }
}
