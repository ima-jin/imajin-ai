import { describe, expect, it } from 'vitest';
import { ATTESTATION_TYPES, MECHANICAL_ATTESTATION_TYPES } from '../src/types/attestation';

describe('emitter registration status history', () => {
  it('uses a recognized mechanical type, never a pending bilateral claim', () => {
    expect(ATTESTATION_TYPES.filter(type => type === 'usage.emitter.registered')).toHaveLength(1);
    expect(MECHANICAL_ATTESTATION_TYPES.filter(type => type === 'usage.emitter.registered')).toHaveLength(1);
  });
});
