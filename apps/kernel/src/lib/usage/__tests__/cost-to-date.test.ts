import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalize, crypto as authCrypto, MECHANICAL_ATTESTATION_TYPES } from '@imajin/auth';
import { verifyUsageCost, verifyUsageCostStdin } from '../../../../../../scripts/verify-usage-cost';

const mocks = vi.hoisted(() => ({
  rows: vi.fn(), billed: vi.fn(), where: vi.fn(), select: vi.fn(), nodeDid: vi.fn(),
}));
vi.mock('@/src/db', () => ({
  db: { select: mocks.select },
  attestations: { id: 'id', contextId: 'contextId', payload: 'payload', type: 'type',
    subjectDid: 'subjectDid', issuerDid: 'issuerDid', revokedAt: 'revokedAt', issuedAt: 'issuedAt' },
  usageBilled: { billedUsd: 'billedUsd', principalDid: 'principalDid', currency: 'currency',
    periodEnd: 'periodEnd', source: 'source', granularity: 'granularity' },
}));
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }), or: (...args: unknown[]) => ({ or: args }),
  eq: (...args: unknown[]) => ({ eq: args }), ne: (...args: unknown[]) => ({ ne: args }),
  asc: (column: unknown) => ({ asc: column }), isNull: (column: unknown) => ({ isNull: column }),
  lte: (...args: unknown[]) => ({ lte: args }), sql: () => 'sum',
}));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: mocks.nodeDid }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ error: vi.fn(), warn: vi.fn() }) }));

import { readCostToDate, sumDailyRollups, type CostRollup } from '../cost-to-date';

const DID = 'did:imajin:public-org';
const NOW = new Date('2026-12-19T00:00:00Z');

function rollup(day = '2026-12-17', cost = 1.25, id = `att_${day}`): CostRollup {
  return {
    id, contextId: `usage-rollup:${DID}:${day}`,
    payload: {
      windowStart: `${day}T00:00:00.000Z`,
      windowEnd: new Date(Date.parse(day) + 86_400_000).toISOString(),
      totalCostEstimateUsd: cost,
      breakdown: [{ resource: 'model:anthropic/private-model', costEstimateUsd: cost,
        source: 'private-source', sessionId: 'private-session' }],
      actingFor: 'private-identity', privateMetadata: 'never-public',
    },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.nodeDid.mockResolvedValue('did:imajin:node');
  mocks.rows.mockResolvedValue([rollup(), rollup('2026-12-18', 2.5)]);
  mocks.billed.mockResolvedValue([{ total: '8.75' }]);
  mocks.where.mockImplementation(() => ({ orderBy: mocks.rows }));
  mocks.select.mockImplementationOnce(() => ({ from: () => ({ where: mocks.where }) }))
    .mockImplementation(() => ({ from: () => ({ where: mocks.billed }) }));
});
afterEach(() => vi.unstubAllEnvs());

describe('daily cost projection', () => {
  it('equals daily rollup totals and contains only aggregate fields and chain ids', () => {
    const result = sumDailyRollups([rollup(), rollup('2026-12-18', 2.5)], DID, NOW);
    expect(result).toEqual({
      currency: 'USD', basis: 'daily-rollups',
      from: '2026-12-17T00:00:00.000Z', asOf: '2026-12-19T00:00:00.000Z',
      incurred: { total: 3.75, byProvider: { anthropic: 3.75 } },
      rollupAttestationIds: ['att_2026-12-17', 'att_2026-12-18'],
    });
    expect(JSON.stringify(result)).not.toMatch(/private/);
  });

  it('does not disclose an emitter-controlled provider label', () => {
    const row = rollup();
    (row.payload as Record<string, unknown>).breakdown = [{ resource: 'model:private-person/model', costEstimateUsd: 1.25 }];
    expect(sumDailyRollups([row], DID, NOW)?.incurred.byProvider).toEqual({ other: 1.25 });
  });

  it('counts raced copies once, choosing the last issued copy', () => {
    const result = sumDailyRollups([rollup(), rollup('2026-12-17', 2, 'att_replacement')], DID, NOW);
    expect(result?.incurred.total).toBe(2);
    expect(result?.rollupAttestationIds).toEqual(['att_replacement']);
  });

  it('does not claim an empty chain is zero cost', () => {
    expect(sumDailyRollups([], DID, NOW)).toBeNull();
  });

  it('retains zero and sub-cent costs without cents rounding', () => {
    expect(sumDailyRollups([rollup('2026-12-17', 0), rollup('2026-12-18', 0.00000001)], DID, NOW)
      ?.incurred.total).toBe(0.00000001);
  });

  it('groups non-model resource names without disclosing them', () => {
    const row = rollup();
    (row.payload as Record<string, unknown>).breakdown = [{ resource: 'external:private-id', costEstimateUsd: 1.25 }];
    expect(sumDailyRollups([row], DID, NOW)?.incurred.byProvider).toEqual({ other: 1.25 });
  });

  it.each([
    ['missing payload', null],
    ['non-day window', { windowEnd: '2026-12-17T01:00:00Z' }],
    ['future day', { windowEnd: '2027-01-01T00:00:00Z' }],
    ['non-midnight', { windowStart: '2026-12-17T01:00:00Z', windowEnd: '2026-12-18T01:00:00Z' }],
    ['invalid date', { windowStart: 'invalid' }],
    ['negative', { totalCostEstimateUsd: -1 }],
    ['infinite', { totalCostEstimateUsd: Infinity }],
    ['missing total', { totalCostEstimateUsd: undefined }],
    ['missing breakdown', { breakdown: null }],
    ['inconsistent total', { totalCostEstimateUsd: 2 }],
    ['bad resource', { breakdown: [{ resource: null, costEstimateUsd: 1.25 }] }],
    ['bad breakdown cost', { breakdown: [{ resource: 'model:a/b', costEstimateUsd: NaN }] }],
    ['negative breakdown cost', { breakdown: [{ resource: 'model:a/b', costEstimateUsd: -1 }] }],
  ])('refuses %s rather than signing a plausible undercount', (_, override) => {
    const row = rollup();
    row.payload = override === null ? null : { ...row.payload as object, ...override };
    expect(() => sumDailyRollups([row], DID, NOW)).toThrow();
  });

  it('refuses another principal/context', () => {
    expect(() => sumDailyRollups([rollup()], 'did:imajin:foreign', NOW)).toThrow();
  });

  it('refuses a numeric overflow', () => {
    expect(() => sumDailyRollups([
      rollup('2026-12-17', Number.MAX_VALUE), rollup('2026-12-18', Number.MAX_VALUE),
    ], DID, NOW)).toThrow('overflow');
  });
});

describe('node-signed cost response', () => {
  it.each([undefined, ''])('refuses a missing public key before reading stdin: %s', key => {
    const readInput = vi.fn();
    expect(() => verifyUsageCostStdin(key, readInput)).toThrow('Missing public key');
    expect(readInput).not.toHaveBeenCalled();
  });

  it('uses the real shared signer and verifies offline with only a public key', async () => {
    const key = authCrypto.generateKeypair();
    vi.stubEnv('AUTH_PRIVATE_KEY', key.privateKey);
    const result = await readCostToDate(DID, NOW);
    expect(result).not.toBeNull();
    expect(result!.payload.incurred).toEqual({ total: 3.75, byProvider: { anthropic: 3.75 } });
    expect(result!.payload.billed).toEqual({ total: 8.75 });
    expect(verifyUsageCost(result!, key.publicKey)).toBe(true);
    expect(verifyUsageCostStdin(key.publicKey, () => JSON.stringify(result))).toBe(true);
    expect(verifyUsageCostStdin('invalid-key', () => JSON.stringify(result))).toBe(false);
    expect(() => verifyUsageCostStdin(key.publicKey, () => 'not JSON')).toThrow();
    expect(verifyUsageCost(result!, authCrypto.generateKeypair().publicKey)).toBe(false);
    expect(verifyUsageCost({ ...result!, payload: { ...result!.payload, incurred: { total: 999 } } }, key.publicKey)).toBe(false);
    for (const field of ['type', 'contextId', 'contextType', 'subjectDid', 'signature'] as const) {
      expect(verifyUsageCost({ ...result!, [field]: 'tampered' }, key.publicKey)).toBe(false);
    }
    expect(verifyUsageCost({ ...result!, issuedAtMs: result!.issuedAtMs + 1 }, key.publicKey)).toBe(false);
    expect(verifyUsageCost({ ...result!, issuedAtMs: NaN }, key.publicKey)).toBe(false);
    expect(verifyUsageCost(result!, 'invalid-key')).toBe(false);
    // Independent reconstruction, rather than relying only on the verifier.
    expect(authCrypto.verifySync(result!.signature, canonicalize({
      subject_did: result!.subjectDid, type: result!.type, context_id: result!.contextId,
      context_type: result!.contextType, payload: result!.payload, issued_at: result!.issuedAtMs,
    }), key.publicKey)).toBe(true);
    expect(MECHANICAL_ATTESTATION_TYPES).toContain('usage.cost-to-date');
    expect(mocks.where).toHaveBeenCalledWith({ and: [
      { eq: ['type', 'usage.rollup'] }, { eq: ['subjectDid', DID] },
      { eq: ['issuerDid', 'did:imajin:node'] }, { isNull: 'revokedAt' },
    ] });
    expect(mocks.rows).toHaveBeenCalledWith({ asc: 'issuedAt' }, { asc: 'id' });
    expect(mocks.billed).toHaveBeenCalledWith({ and: [
      { eq: ['principalDid', DID] }, { eq: ['currency', 'USD'] },
      { lte: ['periodEnd', NOW] }, { or: [{ ne: ['source', 'api'] }, { eq: ['granularity', 'day'] }] },
    ] });
    expect(JSON.stringify(result)).not.toMatch(/private/);
  });

  it('keeps missing billed data null, never replaces the incurred total', async () => {
    vi.stubEnv('AUTH_PRIVATE_KEY', authCrypto.generateKeypair().privateKey);
    mocks.billed.mockResolvedValueOnce([{ total: null }]);
    expect((await readCostToDate(DID, NOW))?.payload.billed).toEqual({ total: null });
  });

  it('returns no aggregate without rollups and never reads billed', async () => {
    mocks.rows.mockResolvedValueOnce([]);
    expect(await readCostToDate(DID, NOW)).toBeNull();
    expect(mocks.billed).not.toHaveBeenCalled();
  });

  it('cannot return an unsigned response when signing is unavailable', async () => {
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    await expect(readCostToDate(DID, NOW)).rejects.toThrow('AUTH_PRIVATE_KEY');
  });

  it('requires a node identity before reading any ledger', async () => {
    mocks.nodeDid.mockResolvedValueOnce('');
    await expect(readCostToDate(DID, NOW)).rejects.toThrow('Node identity');
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it.each(['NaN', '-1', 'Infinity'])('refuses malformed billed totals: %s', async total => {
    mocks.billed.mockResolvedValueOnce([{ total }]);
    await expect(readCostToDate(DID, NOW)).rejects.toThrow('billed');
  });
});
