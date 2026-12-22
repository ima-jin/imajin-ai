/**
 * Connector registry store tests (#1924).
 *
 * What matters here is not the SQL — it is the three properties that make the
 * shadow registry safe to add to a credential path:
 *   1. it writes a REFERENCE (vault field name), never key material;
 *   2. its identity columns come from `CONNECTOR_REGISTRY`, so a row cannot
 *      claim a channel/DID the platform does not serve;
 *   3. every write fails OPEN — a projection error must never fail a seal that
 *      already succeeded, or make a completed revoke look like it failed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { withConnectorConnection } from '../connector-connection-context';
const { warnLog } = vi.hoisted(() => ({ warnLog: vi.fn() }));

const { insertValues, conflictSets, updateSets, insertMock, updateMock, returningRows } = vi.hoisted(() => {
  const insertValues: Record<string, unknown>[] = [];
  const conflictSets: Record<string, unknown>[] = [];
  const updateSets: Record<string, unknown>[] = [];
  const returningRows = {
    insert: [] as Record<string, unknown>[],
    update: [] as Record<string, unknown>[],
  };
  const insertReturning = async () => returningRows.insert;
  const updateReturning = async () => returningRows.update;
  const insertMock = vi.fn(() => ({
    values: (v: Record<string, unknown>) => {
      insertValues.push(v);
      return {
        onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => {
          conflictSets.push(set);
          return Object.assign(Promise.resolve(), { returning: insertReturning });
        },
      };
    },
  }));
  const updateMock = vi.fn(() => ({
    set: (s: Record<string, unknown>) => {
      updateSets.push(s);
      return { where: () => Object.assign(Promise.resolve(), { returning: updateReturning }) };
    },
  }));
  return { insertValues, conflictSets, updateSets, insertMock, updateMock, returningRows };
});

describe('renameConnectorConnection', () => {
  it('materializes a synthetic primary label without installing a field, scope grant or spend cap', async () => {
    returningRows.insert = [{ slot: 'primary', label: 'Personal' }];
    expect(await renameConnectorConnection(OWNER, 'google', 'primary', 'Personal'))
      .toEqual({ slot: 'primary', label: 'Personal' });
    expect(insertValues[0]).toMatchObject({
      id: connectorRegistryId(OWNER, 'google', 'primary'),
      ownerDid: OWNER, provider: 'google', slot: 'primary', label: 'Personal',
    });
    for (const field of ['sealedKeyField', 'scopes', 'accountEmail', 'spendCap', 'expiresAt']) {
      expect(insertValues[0]).not.toHaveProperty(field);
      expect(conflictSets[0]).not.toHaveProperty(field);
      expect(updateSets[0]).not.toHaveProperty(field);
    }
    expect(Object.keys(conflictSets[0]).sort()).toEqual(['label', 'updatedAt']);
  });

  it('renames an existing connection without inserting or replacing any metadata', async () => {
    const existing = { slot: 'primary', label: 'Personal', sealedKeyField: 'google-oauth:did:owner', scopes: ['google:gmail-read'] };
    returningRows.update = [existing];
    expect(await renameConnectorConnection(OWNER, 'google', 'primary', 'Personal')).toEqual(existing);
    expect(insertMock).not.toHaveBeenCalled();
    expect(Object.keys(updateSets[0]).sort()).toEqual(['label', 'updatedAt']);
  });

  it('does not invent an absent nonprimary connection', async () => {
    expect(await renameConnectorConnection(OWNER, 'google', 'missing', 'Missing')).toBeUndefined();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('propagates metadata write failures rather than claiming rename succeeded', async () => {
    insertMock.mockImplementationOnce(() => { throw new Error('database unavailable'); });
    await expect(renameConnectorConnection(OWNER, 'google', 'primary', 'Personal')).rejects.toThrow('database unavailable');
  });
});

vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: unknown, val: unknown) => ({ col, val }),
  ne: (col: unknown, val: unknown) => ({ col, ne: val }),
  or: (...args: unknown[]) => ({ or: args }),
}));

vi.mock('@/src/db', () => ({
  db: {
    insert: insertMock, update: updateMock,
    select: () => ({ from: () => ({ where: async () => insertValues }) }),
  },
  connectors: { ownerDid: 'owner_did', provider: 'provider' },
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: warnLog, error: vi.fn() }),
}));

vi.mock('@/src/lib/vault', () => ({
  sealAndStore: vi.fn(), sealAndStoreV2: vi.fn(),
  loadAndUnseal: vi.fn(), vaultFieldStatus: vi.fn(),
  revokeVaultDelegationGrantsForConnector: vi.fn(),
}));

vi.mock('@/src/lib/notify/connector-events', () => ({
  notifyConnectorCredentialSealed: vi.fn(),
  notifyConnectorCredentialUnsealed: vi.fn(),
}));

import {
  connectorRegistryId,
  recordConnectorRegistration,
  revokeConnectorRegistration,
  syncConnectorRegistrationScopes,
  setConnectorSpendCap,
  renameConnectorConnection,
  listConnectorRegistrations,
} from '../connector-registry-store';

const OWNER = 'did:imajin:farmer';
const SEALED_FIELD = `xai-api-key:${OWNER}`;

beforeEach(() => {
  warnLog.mockClear();
  insertValues.length = 0;
  conflictSets.length = 0;
  updateSets.length = 0;
  insertMock.mockClear();
  updateMock.mockClear();
  returningRows.insert = [];
  returningRows.update = [];
});

// ── Identity ──────────────────────────────────────────────────────────────────

describe('connectorRegistryId', () => {
  it('separates explicit replacement generations without changing historical ids', () => {
    const original = connectorRegistryId(OWNER, 'github', 'work');
    const replacement = connectorRegistryId(OWNER, 'github', 'work', 'inference', 'generation-a');
    expect(replacement).not.toBe(original);
    expect(replacement).toBe(connectorRegistryId(OWNER, 'github', 'work', 'inference', 'generation-a'));
    expect(replacement).not.toBe(connectorRegistryId(OWNER, 'github', 'work', 'inference', 'generation-b'));
  });

  it('preserves historical primary IDs and separates slots, including request context', () => {
    const legacy = `conn_${createHash('sha256').update(`${OWNER}|google`).digest('hex').slice(0, 24)}`;
    expect(connectorRegistryId(OWNER, 'google')).toBe(legacy);
    expect(connectorRegistryId(OWNER, 'google', 'primary')).toBe(legacy);
    expect(connectorRegistryId(OWNER, 'google', 'work')).not.toBe(legacy);
    withConnectorConnection('google', OWNER, 'work', () => {
      expect(connectorRegistryId(OWNER, 'google')).toBe(connectorRegistryId(OWNER, 'google', 'work'));
      expect(connectorRegistryId(OWNER, 'google', 'primary')).toBe(legacy);
    });
  });
  /**
   * The 0114 backfill computes the same expression in SQL. If the two ever
   * disagree, the backfill and the application write two rows for one
   * installation and the unique index turns a connect into a 500.
   */
  it('is deterministic per (owner, provider) and distinct across both axes', () => {
    expect(connectorRegistryId(OWNER, 'xai')).toBe(connectorRegistryId(OWNER, 'xai'));
    expect(connectorRegistryId(OWNER, 'xai')).not.toBe(connectorRegistryId(OWNER, 'gemini'));
    expect(connectorRegistryId(OWNER, 'xai')).not.toBe(connectorRegistryId('did:imajin:other', 'xai'));
    expect(connectorRegistryId(OWNER, 'xai')).toMatch(/^conn_[0-9a-f]{24}$/);
  });
});

// ── recordConnectorRegistration ───────────────────────────────────────────────

describe('recordConnectorRegistration', () => {
  it('persists account identity on insert and reconnect, and clears an old installation ID for OAuth', async () => {
    await recordConnectorRegistration({
      ownerDid: OWNER, provider: 'github', slot: 'work', accountLogin: 'artifactadsinc', installationId: '456',
    });
    for (const payload of [insertValues[0], conflictSets[0]]) {
      expect(payload).toMatchObject({ accountLogin: 'artifactadsinc', installationId: '456' });
    }
    await recordConnectorRegistration({
      ownerDid: OWNER, provider: 'github', slot: 'work', accountLogin: 'operator', installationId: null,
    });
    expect(conflictSets[1]).toMatchObject({ accountLogin: 'operator', installationId: null });
    await recordConnectorRegistration({ ownerDid: OWNER, provider: 'github', slot: 'work' });
    expect(conflictSets[2]).not.toHaveProperty('accountLogin');
    expect(conflictSets[2]).not.toHaveProperty('installationId');
  });
  it.each(['anthropic', 'openai', 'warp', 'moonshot'])('registers %s billing through the same vendor identity path', async vendor => {
    await recordConnectorRegistration({
      ownerDid: OWNER, provider: vendor, purpose: 'billing', sealedKeyField: `billing-reference:${OWNER}`,
    });
    expect(insertValues[0]).toMatchObject({
      ownerDid: OWNER, provider: vendor, purpose: 'billing', channel: vendor,
      connectorDid: `did:imajin:${vendor}-connector`, status: 'active',
    });
    expect(warnLog).not.toHaveBeenCalled();
  });
  it('seals a billing key through the real connector and registers only its field reference without warning', async () => {
    const { sealBillingKey } = await import('@/src/lib/anthropic/billing-connector');
    const { sealAndStoreV2 } = await import('@/src/lib/vault');
    const syntheticKey = randomBytes(32).toString('hex');
    await sealBillingKey(OWNER, syntheticKey);
    expect(sealAndStoreV2).toHaveBeenCalledWith(`anthropic-billing-api-key:${OWNER}`, syntheticKey);
    expect(insertValues[0]).toMatchObject({
      provider: 'anthropic', purpose: 'billing', sealedKeyField: `anthropic-billing-api-key:${OWNER}`,
      channel: 'anthropic', connectorDid: 'did:imajin:anthropic-connector',
    });
    expect(JSON.stringify(insertValues)).not.toContain(syntheticKey);
    expect(warnLog).not.toHaveBeenCalled();
  });
  it('registers independent billing custody under the canonical Anthropic identity without warning', async () => {
    const sealedKeyField = `anthropic-billing-api-key:${OWNER}`;
    await recordConnectorRegistration({ ownerDid: OWNER, provider: 'anthropic', purpose: 'billing', sealedKeyField });
    const rows = await listConnectorRegistrations(OWNER);
    expect(rows).toEqual([expect.objectContaining({
      id: connectorRegistryId(OWNER, 'anthropic', undefined, 'billing'),
      provider: 'anthropic', purpose: 'billing', channel: 'anthropic',
      connectorDid: 'did:imajin:anthropic-connector', sealedKeyField, status: 'active',
    })]);
    expect(connectorRegistryId(OWNER, 'anthropic', undefined, 'billing')).not.toBe(connectorRegistryId(OWNER, 'anthropic'));
    expect(conflictSets[0]).not.toHaveProperty('scopes');
    expect(warnLog).not.toHaveBeenCalled();
  });
  it('records slot metadata without erasing a previously sealed field or existing label', async () => {
    await recordConnectorRegistration({ ownerDid: OWNER, provider: 'google', slot: 'work', accountEmail: 'work@example.test' });
    expect(insertValues[0]).toMatchObject({ slot: 'work', label: 'work', accountEmail: 'work@example.test' });
    expect(conflictSets[0]).not.toHaveProperty('sealedKeyField');
    expect(conflictSets[0]).not.toHaveProperty('label');
  });

  it('uses bound connection context for omitted write selectors', async () => {
    await withConnectorConnection('xai', OWNER, 'work', () =>
      recordConnectorRegistration({ ownerDid: OWNER, provider: 'xai', sealedKeyField: `${SEALED_FIELD}:work` }));
    expect(insertValues[0]).toMatchObject({ slot: 'work', id: connectorRegistryId(OWNER, 'xai', 'work') });
  });
  it('writes the vault FIELD NAME, never anything that could be key material', async () => {
    await recordConnectorRegistration({ ownerDid: OWNER, provider: 'xai', sealedKeyField: SEALED_FIELD });

    expect(insertValues[0]).toMatchObject({
      id: connectorRegistryId(OWNER, 'xai'),
      ownerDid: OWNER,
      provider: 'xai',
      channel: 'xai',
      connectorDid: 'did:imajin:xai-connector',
      sealedKeyField: SEALED_FIELD,
      status: 'active',
    });
  });

  /**
   * Seal time is before the "grant scopes" step, so writing `[]` here would
   * make a freshly rotated key look like a revocation in the registry.
   */
  it('leaves the scope snapshot alone on re-seal', async () => {
    await recordConnectorRegistration({ ownerDid: OWNER, provider: 'xai', sealedKeyField: SEALED_FIELD });

    expect(conflictSets[0]).not.toHaveProperty('scopes');
    expect(conflictSets[0]).toMatchObject({ status: 'active', revokedAt: null });
  });

  it('records no sealed field for a connector that seals nothing', async () => {
    await recordConnectorRegistration({ ownerDid: OWNER, provider: 'mcp' });

    expect(insertValues[0].sealedKeyField).toBeNull();
  });

  it('refuses to invent identity for a provider the static registry does not know', async () => {
    await recordConnectorRegistration({ ownerDid: OWNER, provider: 'not-a-connector' });

    expect(insertMock).not.toHaveBeenCalled();
  });

  it('fails open when the write throws, so a successful seal is not undone', async () => {
    insertMock.mockImplementationOnce(() => { throw new Error('relation does not exist'); });

    await expect(
      recordConnectorRegistration({ ownerDid: OWNER, provider: 'xai', sealedKeyField: SEALED_FIELD }),
    ).resolves.toBeUndefined();
  });
});

// ── revokeConnectorRegistration ───────────────────────────────────────────────

describe('revokeConnectorRegistration', () => {
  it('marks the row revoked and clears the scope snapshot', async () => {
    await revokeConnectorRegistration(OWNER, 'xai');

    expect(updateSets[0]).toMatchObject({ status: 'revoked', scopes: [] });
    expect(updateSets[0].revokedAt).toBeInstanceOf(Date);
  });

  it('fails open, because the credential grant is already revoked by this point', async () => {
    updateMock.mockImplementationOnce(() => { throw new Error('connection reset'); });

    await expect(revokeConnectorRegistration(OWNER, 'xai')).resolves.toBeUndefined();
  });
});

// ── syncConnectorRegistrationScopes ───────────────────────────────────────────

describe('syncConnectorRegistrationScopes', () => {
  it.each(['anthropic', 'openai', 'warp', 'moonshot'])('mirrors and withdraws %s billing scopes identically', async vendor => {
    await syncConnectorRegistrationScopes(OWNER, vendor, [`${vendor}:infer`, `${vendor}:billing`], 'work');
    expect(insertValues).toEqual([
      expect.objectContaining({ provider: vendor, purpose: 'billing', scopes: [`${vendor}:billing`], slot: 'work' }),
      expect.objectContaining({ provider: vendor, scopes: [`${vendor}:infer`, `${vendor}:billing`], slot: 'work' }),
    ]);
    insertValues.length = 0;
    await syncConnectorRegistrationScopes(OWNER, vendor, [], 'work');
    expect(insertValues[0]).toMatchObject({ provider: vendor, purpose: 'billing', scopes: [] });
    expect(warnLog).not.toHaveBeenCalled();
  });
  it.each([
    { scopes: ['anthropic:infer', 'anthropic:billing'], expected: ['anthropic:billing'] },
    { scopes: ['anthropic:infer'], expected: [] },
    { scopes: [], expected: [] },
  ])('mirrors only billing scopes from the shared manifest: $scopes', async ({ scopes, expected }) => {
    await syncConnectorRegistrationScopes(OWNER, 'anthropic', scopes, 'work');
    const billing = insertValues.find(row => row.provider === 'anthropic' && row.purpose === 'billing');
    expect(billing).toMatchObject({
      provider: 'anthropic', purpose: 'billing', channel: 'anthropic', slot: 'work',
      connectorDid: 'did:imajin:anthropic-connector', scopes: expected,
    });
    expect(insertValues.find(row => row.provider === 'anthropic' && row.purpose === 'inference')).toMatchObject({ scopes, slot: 'work' });
    expect(conflictSets[0]).toMatchObject({ scopes: expected });
    expect(warnLog).not.toHaveBeenCalled();
  });

  it('recognizes direct billing scope sync and never copies inference scopes into it', async () => {
    await syncConnectorRegistrationScopes(OWNER, 'anthropic', ['anthropic:infer', 'anthropic:billing'], undefined, 'billing');
    expect(insertValues[0]).toMatchObject({ provider: 'anthropic', purpose: 'billing', scopes: ['anthropic:billing'] });
    expect(warnLog).not.toHaveBeenCalled();
  });
  it('upserts the snapshot, so an OAuth connector with no seal step still registers', async () => {
    await syncConnectorRegistrationScopes(OWNER, 'github', ['github:read']);

    expect(insertValues[0]).toMatchObject({
      provider: 'github',
      channel: 'github',
      connectorDid: 'did:imajin:github-connector',
      scopes: ['github:read'],
    });
    expect(conflictSets[0]).toMatchObject({ scopes: ['github:read'] });
  });

  it('records an empty snapshot when the owner publishes no scopes', async () => {
    await syncConnectorRegistrationScopes(OWNER, 'xai', []);

    expect(conflictSets[0]).toMatchObject({ scopes: [] });
  });

  it('propagates an authority snapshot write failure', async () => {
    insertMock.mockImplementationOnce(() => { throw new Error('deadlock detected'); });

    await expect(syncConnectorRegistrationScopes(OWNER, 'xai', ['xai:infer'])).rejects.toThrow('deadlock detected');
  });

  it('skips a provider the static registry does not know', async () => {
    await syncConnectorRegistrationScopes(OWNER, 'not-a-connector', ['nope:nope']);

    expect(insertMock).not.toHaveBeenCalled();
  });
});

// ── setConnectorSpendCap (#1923) ────────────────────────────────────────────

describe('setConnectorSpendCap', () => {
  it('upserts the declared cap for an (owner, provider) pair', async () => {
    await setConnectorSpendCap(OWNER, 'xai', { amountUsd: 50, period: 'daily' });

    expect(insertValues[0]).toMatchObject({
      id: connectorRegistryId(OWNER, 'xai'),
      ownerDid: OWNER,
      provider: 'xai',
      spendCap: { amountUsd: 50, period: 'daily' },
      status: 'active',
    });
    expect(conflictSets[0]).toMatchObject({ spendCap: { amountUsd: 50, period: 'daily' } });
  });

  it('clears the cap with a null value', async () => {
    await setConnectorSpendCap(OWNER, 'xai', null);

    expect(insertValues[0].spendCap).toBeNull();
    expect(conflictSets[0]).toMatchObject({ spendCap: null });
  });

  it('throws — fails CLOSED — for a provider the static registry does not know', async () => {
    await expect(setConnectorSpendCap(OWNER, 'not-a-connector', { amountUsd: 10, period: 'daily' })).rejects.toThrow();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('propagates a write failure — unlike the shadow-registry writes, this must not fail open', async () => {
    insertMock.mockImplementationOnce(() => { throw new Error('connection reset'); });

    await expect(setConnectorSpendCap(OWNER, 'xai', { amountUsd: 10, period: 'daily' })).rejects.toThrow('connection reset');
  });
});
