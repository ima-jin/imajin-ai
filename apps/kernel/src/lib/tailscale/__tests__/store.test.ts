import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stateAt } from './fixtures';
const mock = vi.hoisted(() => ({
  load: vi.fn(), seal: vi.fn(), create: vi.fn(), execute: vi.fn(), where: vi.fn(), transaction: vi.fn(),
}));
vi.mock('@/src/lib/vault', () => ({ loadAndUnseal: mock.load, sealAndStore: mock.seal }));
vi.mock('@/src/lib/kernel/connector-static-secret', () => ({ createConnectorStaticSecret: mock.create }));
vi.mock('@/src/db', () => ({
  db: { transaction: mock.transaction, selectDistinct: () => ({ from: () => ({ where: mock.where }) }) },
  vaultDelegationGrants: {},
}));
import { inventoryPrincipals, readState, withInventoryLock, writeState } from '../store';
beforeEach(() => {
  vi.clearAllMocks();
  mock.transaction.mockImplementation(async fn => fn({ execute: mock.execute }));
});
describe('existing signed custody and config storage', () => {
  it('uses per-principal signed vault snapshots without deleting historical rows', async () => {
    const state = stateAt();
    mock.load.mockResolvedValueOnce(JSON.stringify(state)).mockResolvedValueOnce(undefined);
    expect(await readState('did:imajin:org')).toEqual(state);
    expect(mock.load).toHaveBeenCalledWith('tailscale-inventory:did:imajin:org');
    expect(await readState('did:imajin:missing')).toBeUndefined();
    await writeState('did:imajin:org', state);
    expect(mock.seal).toHaveBeenCalledWith('tailscale-inventory:did:imajin:org', JSON.stringify(state));
  });
  it('takes a transaction advisory lock before the operation and propagates failure', async () => {
    const operation = vi.fn().mockResolvedValue('done');
    expect(await withInventoryLock('did:imajin:org', operation)).toBe('done');
    expect(mock.execute).toHaveBeenCalledOnce();
    expect(mock.execute.mock.invocationCallOrder[0]).toBeLessThan(operation.mock.invocationCallOrder[0]);
    mock.execute.mockRejectedValueOnce(new Error('lock unavailable'));
    await expect(withInventoryLock('did:imajin:org', operation)).rejects.toThrow();
    expect(operation).toHaveBeenCalledTimes(1);
  });
  it('enumerates custody subjects rather than a best-effort status projection', async () => {
    mock.where.mockResolvedValue([{ did: 'did:imajin:org' }]);
    expect(await inventoryPrincipals()).toEqual(['did:imajin:org']);
    expect(mock.where).toHaveBeenCalledOnce();
  });
});
