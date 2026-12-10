import { GRANT_DEFAULT_TTL, GRANT_MAX_TTL } from '@imajin/auth/grant-scopes';

export type GrantStatusLabel = 'active' | 'expiring' | 'expired' | 'revoked';

const EXPIRING_SOON_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Presentation only: never writes stored authority or changes enforcement. */
export function grantStatusLabel(params: { status: string; expiresAt: string; now?: Date }): GrantStatusLabel {
  if (params.status === 'revoked') return 'revoked';
  const remaining = Date.parse(params.expiresAt) - (params.now ?? new Date()).getTime();
  if (params.status === 'expired' || remaining <= 0) return 'expired';
  if (remaining <= EXPIRING_SOON_WINDOW_MS) return 'expiring';
  return 'active';
}

export function grantExpiryWarning(grant: { status: string; expiresAt: string }): string | null {
  const status = grantStatusLabel(grant);
  if (status === 'expired') return 'Grant expired — renew to restore agent access.';
  if (status === 'expiring') return 'Grant expires within 7 days — renew to keep agent access working.';
  return null;
}

/** Renewal events anchor the current lease without rewriting the original issue date. */
export function previousGrantLeaseMs(grant: {
  issuedAt: string;
  expiresAt: string;
  history: { event: string; createdAt: string }[];
}): number {
  const start = grant.history
    .filter(entry => entry.event === 'renewed')
    .reduce((latest, entry) => Math.max(latest, Date.parse(entry.createdAt)), Date.parse(grant.issuedAt));
  const ttl = Date.parse(grant.expiresAt) - start;
  return Math.min(Number.isFinite(ttl) && ttl > 0 ? ttl : GRANT_DEFAULT_TTL, GRANT_MAX_TTL);
}

export function operatorGrantExpiryWarning(grant: {
  status: string;
  expiresAt: string;
  capabilities: string[];
}, now = Date.now()): string | null {
  const remaining = Date.parse(grant.expiresAt) - now;
  if (grant.status === 'revoked' || !grant.capabilities.includes('operator:approvals') || !Number.isFinite(remaining) || remaining <= 0 || remaining > GRANT_DEFAULT_TTL) return null;
  return `Operator approvals expires in ${Math.ceil(remaining / (60 * 60 * 1000))}h — renew to keep approvals working.`;
}
