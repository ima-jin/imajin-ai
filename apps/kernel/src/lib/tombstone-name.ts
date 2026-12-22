import { createHash } from 'node:crypto';

/** Reserved names retain a stable identity without holding its public name. */
export function tombstoneName(state: 'revoked' | 'removed', identity: string): string {
  return `~${state}-${createHash('sha256').update(identity).digest('hex')}`;
}
