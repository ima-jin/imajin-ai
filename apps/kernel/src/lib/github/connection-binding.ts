import { connectionSlot } from '@/src/lib/kernel/connection-slots';
import { patBinding } from './pat-binding';

export type GithubLayer = 'employee-connection' | 'org-installation';
export type GithubCredential = 'pat' | 'oauth' | 'installation';
export interface GithubTokenBinding {
  grantId: string;
  ownerDid: string;
  audienceDid: string;
}

export function isGithubTokenBinding(value: unknown): value is GithubTokenBinding {
  if (!value || typeof value !== 'object') return false;
  const binding = value as Record<string, unknown>;
  return Object.keys(binding).length === 3
    && ['grantId', 'ownerDid', 'audienceDid'].every(key =>
      typeof binding[key] === 'string' && binding[key].length > 0 && binding[key].length <= 256);
}
const PREFIXES = {
  oauth: 'did:imajin:github-connection:',
  installation: 'did:imajin:github-installation:',
} as const;

/** Exact credential selectors only. GitHub, not the proxy, interprets permissions. */
export function githubConnectionBinding(audience: unknown) {
  const pat = patBinding(audience);
  if (pat) return { ...pat, credential: 'pat' as const };
  if (!audience || typeof audience !== 'object') return null;
  const value = audience as { type?: unknown; values?: unknown };
  if (value.type !== 'dids' || !Array.isArray(value.values) || value.values.length !== 1) return null;
  const targetDid: unknown = value.values[0];
  if (typeof targetDid !== 'string') return null;
  for (const [credential, prefix] of Object.entries(PREFIXES)) {
    if (!targetDid.startsWith(prefix)) continue;
    try {
      return { label: connectionSlot(targetDid.slice(prefix.length)), targetDid,
        credential: credential as 'oauth' | 'installation' };
    } catch { return null; }
  }
  return null;
}
