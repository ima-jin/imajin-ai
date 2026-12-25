import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ getLegalEntity: vi.fn(), broker: vi.fn() }));
vi.mock('@/src/lib/profile/legal-entity', () => ({ getLegalEntity: h.getLegalEntity }));
vi.mock('@imajin/bus', () => ({
  broker: h.broker,
  isBrokerRelease: () => true,
}));
import { releaseLegalEntity } from '@/src/lib/profile/legal-entity-release';
import { LEGAL_ENTITY_FIELDS } from '@/src/lib/profile/legal-entity-schema';
import { composeLegalEntity, parseLegalEntity } from '@/src/lib/profile/legal-entity-document';
import { legalEntityFixture, ownerDid } from '@/src/lib/profile/__tests__/legal-entity-fixture';
import { issuerSnapshotOf, snapshotAddressOf, snapshotIssuer, snapshotNameOf } from '../issuer-snapshot';

beforeEach(() => {
  vi.clearAllMocks();
  h.getLegalEntity.mockReset().mockResolvedValue(null);
  // Even a ready raw consent response cannot be used by an anonymous snapshot.
  h.broker.mockResolvedValue({ status: 'released', data: { legalName: 'Consent value' }, envelope: { mode: 'raw' } });
});

describe('public-only invoice snapshot', () => {
  it.each(LEGAL_ENTITY_FIELDS)('excludes gated %s while preserving every public component', async field => {
    for (const gate of ['on-consent', 'never'] as const) {
      const input = legalEntityFixture();
      for (const name of LEGAL_ENTITY_FIELDS) input.visibility[name] = 'public';
      input.visibility[field] = gate;
      const { releasePolicy } = parseLegalEntity(composeLegalEntity(ownerDid, input), ownerDid);
      h.getLegalEntity.mockImplementation((did, viewer) => releaseLegalEntity(did, viewer, input, releasePolicy));
      const result = await snapshotIssuer(ownerDid, 'Public display name');
      expect(h.getLegalEntity).toHaveBeenLastCalledWith(ownerDid, null);
      const expected = { legalName: input.legalName, operatingName: input.operatingName, address: { ...input.address } };
      if (field === 'legalName' || field === 'operatingName') {
        Reflect.deleteProperty(expected, field);
      } else {
        Reflect.deleteProperty(expected.address, field.slice('address.'.length));
      }
      expect(result).toEqual({ ...expected, displayName: 'Public display name' });
      expect(h.broker).not.toHaveBeenCalled();
    }
  });

  it('retains only the display fallback for a missing or unverifiable legal source', async () => {
    expect(await snapshotIssuer(ownerDid, 'Public display name')).toEqual({ displayName: 'Public display name' });
  });

  it('does not swallow a disclosure lookup failure or fall back to private data', async () => {
    h.getLegalEntity.mockRejectedValue(new Error('Unavailable'));
    await expect(snapshotIssuer(ownerDid, 'Public display name')).rejects.toThrow('Unavailable');
  });

  it('formats legal and operating names without duplicates, falling back to display name', () => {
    expect(snapshotNameOf({ displayName: 'Acme' })).toBe('Acme');
    expect(snapshotNameOf({ displayName: 'Acme', legalName: 'Acme' })).toBe('Acme');
    expect(snapshotNameOf({ displayName: 'Acme', legalName: 'Acme Ltd' })).toBe('Acme Ltd · Acme');
    expect(snapshotNameOf({ displayName: 'Profile', legalName: 'Acme Ltd', operatingName: 'Trading' })).toBe('Acme Ltd · Trading');
  });

  it('formats only stored released address components, including partial addresses', () => {
    expect(snapshotAddressOf(null)).toBeNull();
    expect(snapshotAddressOf({ displayName: 'Acme' })).toBeNull();
    expect(snapshotAddressOf({ displayName: 'Acme', address: {} })).toBeNull();
    expect(snapshotAddressOf({ displayName: 'Acme', address: { city: 'Toronto', country: 'CA' } })).toBe('Toronto\nCA');
    expect(snapshotAddressOf({ displayName: 'Acme', address: {
      line1: '1 St', line2: 'Unit 2', city: 'Toronto', region: 'ON', postalCode: 'M5V 1A1', country: 'CA',
    } })).toBe('1 St\nUnit 2\nToronto\nON\nM5V 1A1\nCA');
  });

  it.each([null, undefined, {}, { issuer: null }])('reads no snapshot from a legacy manifest %#', manifest => {
    expect(issuerSnapshotOf(manifest)).toBeNull();
  });

  it('reads the snapshot from the stored manifest', () => {
    const issuer = { displayName: 'Acme' };
    expect(issuerSnapshotOf({ issuer })).toEqual(issuer);
  });
});
