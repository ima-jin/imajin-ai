import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const state: { selectRows: unknown[]; returningRow: unknown } = { selectRows: [], returningRow: undefined };
  const insertValues: Record<string, unknown>[] = [];
  const conflictSets: Record<string, unknown>[] = [];
  const conflictWhere: unknown[] = [];
  const predicates: unknown[] = [];
  const auditValues = vi.fn();
  const prepareAudit = vi.fn();
  const transaction = vi.fn(async fn => fn({
    insert: table => table === 'attestations' ? { values: auditValues } : insertMock(),
  }));

  function mockWhere(predicate: unknown) {
    predicates.push(predicate);
    return {
      limit: async () => state.selectRows,
      orderBy: async () => state.selectRows,
    };
  }

  function mockFrom() {
    return { where: mockWhere };
  }

  const selectMock = vi.fn(() => ({ from: mockFrom }));

  async function mockReturning() {
    return [state.returningRow];
  }

  function mockOnConflictDoUpdate({ set, setWhere }: { set: Record<string, unknown>; setWhere?: unknown }) {
    conflictSets.push(set);
    conflictWhere.push(setWhere);
    return { returning: mockReturning };
  }

  function mockValues(v: Record<string, unknown>) {
    insertValues.push(v);
    return { onConflictDoUpdate: mockOnConflictDoUpdate };
  }

  const insertMock = vi.fn(() => ({ values: mockValues }));

  return { state, insertValues, conflictSets, conflictWhere, selectMock, insertMock, predicates, auditValues, prepareAudit, transaction };
});

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ col, val }),
  or: (...conditions: unknown[]) => ({ or: conditions }),
}));

vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({
  prepareMechanicalAttestation: mocks.prepareAudit,
}));

vi.mock('@/src/db', () => ({
  db: { select: mocks.selectMock, transaction: mocks.transaction },
  attestations: 'attestations',
  usageEmitters: {
    source: 'source',
    issuerDid: 'issuer_did',
    actingFor: 'acting_for',
    status: 'status',
    createdAt: 'created_at',
  },
}));

import { getEmitter, listEmittersForIssuer, listEmittersForPrincipal, upsertEmitter, callerMatchesEmitter, isActiveEmitter } from '../emitters-store';

const ISSUER = 'did:imajin:jin';

beforeEach(() => {
  mocks.prepareAudit.mockReset().mockResolvedValue({ id: 'audit' });
  mocks.auditValues.mockReset();
  mocks.transaction.mockClear();
  mocks.state.selectRows = [];
  mocks.state.returningRow = { source: 'adapter:claude-code', issuerDid: ISSUER, status: 'active' };
  mocks.insertValues.length = 0;
  mocks.predicates.length = 0;
  mocks.conflictSets.length = 0;
  mocks.conflictWhere.length = 0;
  mocks.selectMock.mockClear();
  mocks.insertMock.mockClear();
});

describe('getEmitter', () => {
  it('returns the first matching row', async () => {
    const emitterRow = { source: 'adapter:claude-code', issuerDid: ISSUER, actingFor: null, status: 'active' };
    mocks.state.selectRows = [emitterRow];

    await expect(getEmitter('adapter:claude-code')).resolves.toEqual(emitterRow);
  });

  it('returns undefined when no row matches', async () => {
    await expect(getEmitter('adapter:unknown')).resolves.toBeUndefined();
  });
});

describe('listEmittersForIssuer', () => {
  it('returns every row selected for the issuer', async () => {
    const rows = [{ source: 'adapter:claude-code' }, { source: 'adapter:warp' }];
    mocks.state.selectRows = rows;

    await expect(listEmittersForIssuer(ISSUER)).resolves.toEqual(rows);
  });
});

describe('listEmittersForPrincipal', () => {
  it.each([ISSUER, 'did:imajin:org'])('includes only registrations owned by or acting for %s', async principal => {
    const rows = [{ source: 'adapter:warp' }];
    mocks.state.selectRows = rows;
    expect(await listEmittersForPrincipal(principal)).toEqual(rows);
    expect(mocks.predicates).toEqual([{ or: [{ col: 'issuer_did', val: principal }, { col: 'acting_for', val: principal }] }]);
  });
});

describe('upsertEmitter', () => {
  it('returns an ownership refusal without recording a registration attestation', async () => {
    mocks.state.returningRow = undefined;
    await expect(upsertEmitter({
      source: 'adapter:claude-code', reader: 'tail-jsonl', issuerDid: 'did:imajin:another-issuer', status: 'dormant',
    })).resolves.toBeUndefined();
    expect(mocks.conflictWhere).toEqual([{ col: 'issuer_did', val: 'did:imajin:another-issuer' }]);
    expect(mocks.auditValues).not.toHaveBeenCalled();
  });

  it('signs a retained status snapshot and stores it in the registry transaction', async () => {
    await upsertEmitter({ source: 'adapter:claude-code', reader: 'tail-jsonl', issuerDid: ISSUER, status: 'dormant' });
    expect(mocks.prepareAudit).toHaveBeenCalledWith({
      subjectDid: ISSUER, type: 'usage.emitter.registered',
      contextId: 'adapter:claude-code', contextType: 'usage-emitter',
      payload: { source: 'adapter:claude-code', reader: 'tail-jsonl', status: 'dormant', issuerDid: ISSUER, actingFor: null },
    });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.auditValues).toHaveBeenCalledWith({ id: 'audit' });
  });

  it('writes nothing if signing is unavailable', async () => {
    mocks.prepareAudit.mockRejectedValue(new Error('Signing unavailable'));
    await expect(upsertEmitter({ source: 'adapter:claude-code', reader: 'tail-jsonl', issuerDid: ISSUER, status: 'dormant' }))
      .rejects.toThrow('Signing unavailable');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('propagates audit persistence failure so the transaction cannot commit', async () => {
    mocks.auditValues.mockRejectedValue(new Error('Audit unavailable'));
    await expect(upsertEmitter({ source: 'adapter:claude-code', reader: 'tail-jsonl', issuerDid: ISSUER, status: 'dormant' }))
      .rejects.toThrow('Audit unavailable');
  });

  it('persists explicit dormancy on insert and update', async () => {
    await upsertEmitter({ source: 'harness:nanoclaw', reader: 'tail-jsonl', issuerDid: ISSUER, status: 'dormant' });
    expect(mocks.insertValues[0].status).toBe('dormant');
    expect(mocks.conflictSets[0].status).toBe('dormant');
  });

  it('inserts with defaults for optional fields', async () => {
    mocks.state.returningRow = { source: 'adapter:claude-code', issuerDid: ISSUER, status: 'active' };

    await upsertEmitter({ source: 'adapter:claude-code', reader: 'tail-jsonl', issuerDid: ISSUER });

    expect(mocks.insertValues[0]).toMatchObject({
      source: 'adapter:claude-code',
      reader: 'tail-jsonl',
      issuerDid: ISSUER,
      actingFor: null,
      keyField: null,
      cadence: null,
      config: {},
      status: 'active',
    });
  });

  it('upserts on conflict, refreshing every mutable field', async () => {
    mocks.state.returningRow = { source: 'adapter:claude-code' };

    await upsertEmitter({ source: 'adapter:claude-code', reader: 'push', issuerDid: ISSUER, status: 'revoked' });

    expect(mocks.conflictSets[0]).toMatchObject({ reader: 'push', issuerDid: ISSUER, status: 'revoked' });
    expect(mocks.conflictWhere).toEqual([{ col: 'issuer_did', val: ISSUER }]);
  });

  it('returns the upserted row', async () => {
    mocks.state.returningRow = { source: 'adapter:claude-code', reader: 'tail-jsonl' };

    await expect(
      upsertEmitter({ source: 'adapter:claude-code', reader: 'tail-jsonl', issuerDid: ISSUER }),
    ).resolves.toEqual(mocks.state.returningRow);
  });
});

describe('callerMatchesEmitter', () => {
  it('matches the issuer DID', () => {
    expect(callerMatchesEmitter({ issuerDid: ISSUER, actingFor: null }, ISSUER)).toBe(true);
  });

  it('matches the actingFor DID when present', () => {
    expect(callerMatchesEmitter({ issuerDid: ISSUER, actingFor: 'did:imajin:agent' }, 'did:imajin:agent')).toBe(true);
  });

  it('rejects a caller that is neither', () => {
    expect(callerMatchesEmitter({ issuerDid: ISSUER, actingFor: null }, 'did:imajin:someone-else')).toBe(false);
  });
});

describe('isActiveEmitter', () => {
  it('is false for an explicitly dormant row', () => {
    expect(isActiveEmitter({ status: 'dormant' })).toBe(false);
  });

  it('is false for undefined', () => {
    expect(isActiveEmitter(undefined)).toBe(false);
  });

  it('is false for a revoked row', () => {
    expect(isActiveEmitter({ status: 'revoked' })).toBe(false);
  });

  it('is true for an active row', () => {
    expect(isActiveEmitter({ status: 'active' })).toBe(true);
  });
});
