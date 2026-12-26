import { beforeEach, describe, expect, it, vi } from 'vitest';
import { crypto } from '@imajin/auth';
import { didFromPublicKey } from '@/src/lib/auth/crypto';
import { sealAgentKeyToBox, signCustodiedAgentMessage } from '../agent-key-delivery';

const h = vi.hoisted(() => ({
  select: vi.fn(), where: vi.fn(), owner: vi.fn(), get: vi.fn(), apply: vi.fn(), tier1: vi.fn(),
}));
vi.mock('@/src/db', () => ({
  db: { transaction: async (callback: (tx: unknown) => unknown) => callback({ select: h.select }) },
  identities: { id: 'id' },
  vaultDelegationGrants: { subject: 'subject', field: 'field', grantedTo: 'grantedTo', purpose: 'purpose', status: 'status' },
}));
vi.mock('drizzle-orm', () => ({
  eq: (column: unknown, value: unknown) => ({ column, value }),
  and: (...conditions: unknown[]) => conditions,
}));
vi.mock('@/src/lib/auth/agent-owner', () => ({ resolveStoredAgentOwner: h.owner }));
vi.mock('../index', () => ({ _applyDelegationGrant: h.apply, vaultService: { get: h.get } }));
vi.mock('../sealing', () => ({
  isVaultTier1: h.tier1,
  getNodeSigningIdentity: () => ({ senderDid: 'did:imajin:node' }),
  getNodeXPrivateKey: () => 'unused-node-key',
  getNodeXPublicKey: () => 'unused-node-public-key',
}));
vi.mock('@imajin/vault-core', () => ({
  sealSecret: () => 'box-ciphertext', wrapFieldKey: () => 'box-wrapped-key',
}));

const key = crypto.generateKeypair();
const agentDid = didFromPublicKey(key.publicKey);
const ownerDid = 'did:imajin:business';
const payload = 'canonical message payload';

function query(rows: unknown[]) {
  return { from: () => ({ where: (condition: unknown) => {
    h.where(condition);
    return { for: async () => rows };
  } }) };
}

function grantRows(rows: unknown[]) {
  h.select.mockReset().mockReturnValueOnce(query(rows))
    .mockReturnValueOnce(query([{ subtype: 'agent', publicKey: key.publicKey }]));
}

beforeEach(() => {
  vi.resetAllMocks();
  h.owner.mockResolvedValue({ ownerDid });
  h.get.mockResolvedValue({ senderPubkey: 'entry-signer' });
  h.apply.mockResolvedValue(key.privateKey);
  h.tier1.mockReturnValue(false);
  grantRows([{ oneTime: false, expiresAt: null }]);
});

describe('agent key custody for message signing', () => {
  it('signs with the matching agent key under the existing subject/node/purpose-bound grant', async () => {
    const signature = await signCustodiedAgentMessage(agentDid, payload);
    expect(crypto.verifySync(signature, payload, key.publicKey)).toBe(true);
    expect(h.owner).toHaveBeenCalledWith(agentDid, expect.objectContaining({ select: h.select }));
    expect(h.where.mock.calls[0][0]).toEqual([
      { column: 'subject', value: ownerDid },
      { column: 'field', value: `agent-key:${ownerDid}:${agentDid}` },
      { column: 'grantedTo', value: 'did:imajin:node' },
      { column: 'purpose', value: `agent-instance:${agentDid}` },
      { column: 'status', value: 'active' },
    ]);
    expect(h.get).toHaveBeenCalledWith(`agent-key:${ownerDid}:${agentDid}`);
    expect(h.apply).toHaveBeenCalledWith(
      { senderPubkey: 'entry-signer' }, { oneTime: false, expiresAt: null },
      'unused-node-key', 'entry-signer',
    );
  });

  it('refuses missing, ambiguous or revoked stored ownership without a membership fallback', async () => {
    h.owner.mockResolvedValue(null);
    await expect(signCustodiedAgentMessage(agentDid, payload)).rejects.toThrow('Agent custody unavailable');
    expect(h.select).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('refuses unsupported custody tiers', async () => {
    h.tier1.mockReturnValue(true);
    await expect(signCustodiedAgentMessage(agentDid, payload)).rejects.toThrow('Agent custody unavailable');
    expect(h.get).not.toHaveBeenCalled();
  });

  it.each([
    { rows: [] }, { rows: [{}, {}] }, { rows: [{ oneTime: true }] },
    { rows: [{ expiresAt: new Date(0) }] },
  ])('refuses missing/ambiguous/one-time/expired grant %#', async ({ rows }) => {
    grantRows(rows);
    await expect(signCustodiedAgentMessage(agentDid, payload)).rejects.toThrow('Agent custody unavailable');
    expect(h.apply).not.toHaveBeenCalled();
  });

  it.each([null, { deleted: true }])('refuses absent or tombstoned custody entry %#', async entry => {
    h.get.mockResolvedValue(entry);
    await expect(signCustodiedAgentMessage(agentDid, payload)).rejects.toThrow('Agent custody unavailable');
    expect(h.apply).not.toHaveBeenCalled();
  });

  it.each([
    { rows: [] }, { rows: [{ subtype: 'agent', publicKey: key.publicKey, suspendedAt: new Date() }] },
    { rows: [{ subtype: 'human', publicKey: key.publicKey }] },
  ])('refuses missing, suspended or non-agent stored identity %#', async ({ rows }) => {
    h.select.mockReset().mockReturnValueOnce(query([{}])).mockReturnValueOnce(query(rows));
    await expect(signCustodiedAgentMessage(agentDid, payload)).rejects.toThrow('Agent custody unavailable');
    expect(h.apply).not.toHaveBeenCalled();
  });

  it.each([null, crypto.generateKeypair().privateKey])('refuses an absent or mismatched recovered key %#', async seed => {
    h.apply.mockResolvedValue(seed);
    await expect(signCustodiedAgentMessage(agentDid, payload)).rejects.toThrow('Agent custody unavailable');
  });

  it('refuses a public key not bound to the requested agent DID', async () => {
    await expect(signCustodiedAgentMessage('did:imajin:other', payload)).rejects.toThrow('Agent custody unavailable');
  });

  it('propagates vault integrity refusal rather than signing a replacement', async () => {
    h.apply.mockRejectedValue(new Error('Vault verification refused'));
    await expect(signCustodiedAgentMessage(agentDid, payload)).rejects.toThrow('Vault verification refused');
  });

  it('keeps the box delivery response sealed and keyless', async () => {
    const result = await sealAgentKeyToBox({ select: h.select } as never, ownerDid, agentDid, 'box-key');
    expect(result).toEqual({
      agentDid, publicKey: key.publicKey, sealed: 'box-ciphertext',
      wrappedKey: 'box-wrapped-key', senderPublicKey: 'unused-node-public-key',
    });
    expect(JSON.stringify(result)).not.toContain(key.privateKey);
  });
});
