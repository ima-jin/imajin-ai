import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { tombstoneName } from '../tombstone-name';

describe('shared reserved tombstone names', () => {
  it.each(['revoked', 'removed'] as const)('uses the full stable identity digest for %s', state => {
    const identity = 'did:imajin:retained';
    const name = tombstoneName(state, identity);
    expect(name).toBe(`~${state}-${createHash('sha256').update(identity).digest('hex')}`);
    expect(tombstoneName(state, identity)).toBe(name);
    expect(tombstoneName(state, `${identity}-other`)).not.toBe(name);
  });
});
