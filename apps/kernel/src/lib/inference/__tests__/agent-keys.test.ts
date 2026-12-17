import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { usageIncurred } from '@/src/db/schemas/usage';
import { agentKeyProviders, mutateAgentKey, parseAgentKeyInput, readAgentKeys, recentAgentKeyUsage } from '../agent-keys';

const mocks = vi.hoisted(() => ({
  select: vi.fn(), insert: vi.fn(), values: vi.fn(), where: vi.fn(), orderBy: vi.fn(), limit: vi.fn(),
  history: vi.fn(), status: vi.fn(), registrations: vi.fn(), seal: vi.fn(), revoke: vi.fn(),
  tombstone: vi.fn(), attest: vi.fn(),
}));
vi.mock('@/src/db', async () => ({
  db: { select: mocks.select, insert: mocks.insert },
  ...(await import('@/src/db/schemas/usage')),
  identities: { id: 'identity-id', scope: 'scope' }, attestations: 'attestations',
}));
vi.mock('@/src/lib/vault', () => ({
  vaultService: { getHistory: mocks.history }, deleteFromVault: mocks.tombstone,
}));
vi.mock('@/src/lib/vault/field-status', () => ({ vaultFieldStatus: mocks.status }));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({ listConnectorRegistrations: mocks.registrations }));
vi.mock('@/src/lib/kernel/member-connection-gate', () => ({
  isLiveConnection: (row: { status: string; revokedAt?: Date; expiresAt?: Date }) =>
    row.status === 'active' && !row.revokedAt && (!row.expiresAt || row.expiresAt.getTime() > Date.now()),
  hasOrgConnectionProvenance: (row: { loadedAt?: Date; loadedByDid?: string }) => !!row.loadedAt && !!row.loadedByDid,
}));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: mocks.attest }));
vi.mock('@/src/lib/anthropic/connector', () => ({ sealApiKey: mocks.seal, revokeApiKey: mocks.revoke }));

const agent = 'did:imajin:agent';
const person = 'did:imajin:controller';
const org = 'did:imajin:org';
const at = '2026-12-16T18:00:00.000Z';
beforeEach(() => {
  vi.resetAllMocks();
  const query = {
    from: vi.fn().mockReturnThis(), where: mocks.where.mockReturnThis(),
    orderBy: mocks.orderBy.mockReturnThis(), limit: mocks.limit.mockResolvedValue([]),
  };
  mocks.select.mockReturnValue(query);
  mocks.insert.mockReturnValue({ values: mocks.values });
  mocks.history.mockResolvedValue([]);
  mocks.status.mockResolvedValue('absent');
  mocks.registrations.mockResolvedValue([]);
  mocks.attest.mockImplementation(async input => ({ id: 'attestation', ...input }));
});

describe('agent key input', () => {
  it.each([
    null, [], 'text', {}, { provider: '__proto__', token: 'example' },
    { provider: 'warp', token: 'example' }, { provider: 'anthropic' },
    { provider: 'anthropic', token: 5 }, { provider: 'anthropic', token: '  ' },
    { provider: 'anthropic', token: 'x'.repeat(16_385) },
    { provider: 'anthropic', token: 'example', extra: true },
    { provider: 'anthropic', token: 'example', modelId: 1 },
    { provider: 'anthropic', token: 'example', modelId: ' ' },
    { provider: 'anthropic', token: 'example', modelId: 'x'.repeat(201) },
    { provider: 'anthropic', token: 'example', modelId: 'example-model' },
  ])('rejects invalid input without echoing it: case %#', raw => {
    expect(parseAgentKeyInput(raw)).toBeNull();
  });
  it.each(agentKeyProviders)('accepts supported provider %s', provider => {
    expect(parseAgentKeyInput({ provider, token: ' example ', modelId: ' model-one ' }))
      .toEqual({ provider, token: 'example', modelId: 'model-one' });
  });
});

describe('metadata-only key reads', () => {
  it('reads only attribution columns, bounds and orders usage for this agent', async () => {
    await recentAgentKeyUsage(agent);
    expect(Object.keys(mocks.select.mock.calls[0][0])).toEqual([
      'id', 'turnId', 'provider', 'keySource', 'speakerDid', 'speakerReferenceId', 'createdAt',
    ]);
    expect(mocks.select.mock.calls[0][0].keySource).toBe(usageIncurred.keySource);
    const query = new PgDialect().sqlToQuery(mocks.where.mock.calls[0][0]);
    expect(query.sql).toContain('"usage"."incurred"."agent_did"');
    expect(query.params).toEqual([agent, 'inference-passthrough']);
    expect(mocks.orderBy).toHaveBeenCalledWith(expect.anything(), expect.anything());
    expect(mocks.limit).toHaveBeenCalledWith(20);
  });
  it('projects status and bounded custody history, never vault blobs or fields', async () => {
    mocks.history.mockResolvedValue(Array.from({ length: 12 }, (_, index) => ({
      timestamp: at, deleted: index === 0, encrypted: 'private-blob', signature: 'private-signature',
    })));
    mocks.status.mockResolvedValue('ready');
    const result = await readAgentKeys(agent, null);
    expect(result.own).toHaveLength(agentKeyProviders.length);
    expect(result.own[0]).toEqual({
      provider: 'gemini', status: 'ready',
      history: Array.from({ length: 10 }, (_, index) => ({ at, action: index === 0 ? 'removed' : 'sealed' })),
    });
    expect(result.org).toEqual({ did: null, keys: [] });
    expect(JSON.stringify(result)).not.toMatch(/private-blob|private-signature|api-key/);
    expect(mocks.seal).not.toHaveBeenCalled();
  });
  it.each(['actor', 'business'])('uses stored %s owner, never the session personal DID, for fallback', async scope => {
    mocks.limit.mockResolvedValueOnce([{ scope }]).mockResolvedValueOnce([]);
    const row = {
      provider: 'anthropic', purpose: 'inference', slot: 'primary', status: 'active',
      loadedAt: new Date(at), loadedByDid: person, sealedKeyField: 'private-field',
    };
    mocks.registrations.mockResolvedValue([
      row, { ...row, slot: 'other' }, { ...row, purpose: 'billing' },
      { ...row, status: 'revoked' }, { ...row, revokedAt: new Date(at) },
      { ...row, expiresAt: new Date(0) }, { ...row, loadedByDid: null },
      { ...row, sealedKeyField: null }, { ...row, provider: 'warp' },
    ]);
    const result = await readAgentKeys(agent, scope === 'actor' ? person : org);
    if (scope === 'business') {
      expect(mocks.registrations).toHaveBeenCalledWith(org);
      expect(result.org).toEqual({ did: org, keys: [{ provider: 'anthropic', status: 'loaded', loadedAt: new Date(at) }] });
    } else {
      expect(mocks.registrations).not.toHaveBeenCalled();
      expect(result.org).toEqual({ did: null, keys: [] });
    }
    expect(JSON.stringify(result)).not.toContain('private-field');
  });
});

describe('existing vault mutation path', () => {
  it('does not mutate custody when the metadata attestation cannot be signed', async () => {
    mocks.attest.mockRejectedValue(new Error('unavailable'));
    await expect(mutateAgentKey(agent, person, 'anthropic')).rejects.toThrow('unavailable');
    expect(mocks.revoke).not.toHaveBeenCalled();
    expect(mocks.tombstone).not.toHaveBeenCalled();
    expect(mocks.values).not.toHaveBeenCalled();
  });
  it('seals for the agent, not the controller, and attests metadata only', async () => {
    await mutateAgentKey(agent, person, 'anthropic', { provider: 'anthropic', token: 'example', modelId: 'model-one' });
    expect(mocks.seal).toHaveBeenCalledWith(agent, 'example', undefined, 'model-one');
    expect(mocks.attest).toHaveBeenCalledWith(expect.objectContaining({
      subjectDid: agent, payload: { actorDid: person, provider: 'anthropic', action: 'sealed' },
    }));
    expect(JSON.stringify(mocks.values.mock.calls)).not.toContain('example');
    expect(mocks.tombstone).not.toHaveBeenCalled();
  });
  it('revokes access and appends a signed tombstone, retaining history', async () => {
    await mutateAgentKey(agent, person, 'anthropic');
    expect(mocks.revoke).toHaveBeenCalledWith(agent);
    expect(mocks.tombstone).toHaveBeenCalledWith(`anthropic-api-key:${agent}`);
    expect(mocks.attest).toHaveBeenCalledWith(expect.objectContaining({
      payload: { actorDid: person, provider: 'anthropic', action: 'removed' },
    }));
  });
});
