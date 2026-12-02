import { beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalize, crypto as authCrypto } from '@imajin/auth';
import { computeApprovalContentHash, validateApprovalRequestedPayload } from '../operator-approvals';
import { verifyApprovalBridge } from '../operator-approval-bridge';

const mocks = vi.hoisted(() => ({ limit: vi.fn(), resolve: vi.fn() }));
vi.mock('@/src/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.limit }) }) }) },
  notifications: { id: 'id', data: 'data' },
  identities: {},
}));
vi.mock('@imajin/auth/resolve-db', () => ({ createDbResolver: () => mocks.resolve }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeSelfInfo: vi.fn() }));

const keypair = authCrypto.generateKeypair();
const bridge = { degraded: true, reason: 'grant expired', fix: '/auth/agents' };

function fixture(source = 'system-agent') {
  const fields = {
    proposalId: 'proposal-bridge', source,
    kind: `${source}:${source === 'gateway-exec' ? 'command' : 'update'}`,
    summary: 'An approval', keysTouched: [],
    detail: {
      bridge, sourceRevision: 'revision-1', command: 'pwd', host: 'gateway', cwd: '/tmp',
      agentId: 'agent', requestedBy: 'did:imajin:agent', approvalId: 'approval-1',
      expiresAt: '2027-01-01T00:00:00.000Z',
    },
  };
  const contentHash = computeApprovalContentHash(fields);
  const data = {
    ...fields, contentHash: `sha256:${contentHash}`, signerDid: 'did:imajin:agent',
    signature: authCrypto.signSync(canonicalize(fields), keypair.privateKey),
  };
  const row = {
    proposalId: fields.proposalId, notificationId: 'notification-1',
    signerDid: data.signerDid, contentHash, detail: fields.detail,
  };
  mocks.limit.mockResolvedValue([{ data }]);
  return { fields, data, row };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolve.mockResolvedValue({ publicKey: keypair.publicKey });
});

describe('verifyApprovalBridge', () => {
  it.each(['system-agent', 'skill-workshop', 'gateway-exec'])('verifies original %s evidence after notify detail normalization', async source => {
    const { data, row } = fixture(source);
    const normalized = validateApprovalRequestedPayload(data);
    expect(normalized.ok).toBe(true);
    mocks.limit.mockResolvedValue([{ data: { ...data, detail: normalized.detail } }]);
    expect(await verifyApprovalBridge({ ...row, detail: normalized.detail ?? null })).toBe(true);
    expect(mocks.resolve).toHaveBeenCalledWith(data.signerDid);
  });

  it.each(['notificationId', 'signerDid', 'contentHash'] as const)('fails closed without stored %s', async field => {
    const { row } = fixture();
    expect(await verifyApprovalBridge({ ...row, [field]: null })).toBe(false);
    expect(mocks.limit).not.toHaveBeenCalled();
  });

  it.each([
    { signature: undefined }, { signature: 'not-a-signature' }, { signature: '0'.repeat(128) },
    { proposalId: 'another-proposal' }, { signerDid: 'did:imajin:another-agent' },
    { contentHash: '0'.repeat(64) }, { summary: 'tampered summary' },
    { detail: { bridge: { ...bridge, reason: 'tampered' } } },
  ])('rejects missing, invalid or substituted signed evidence: %j', async change => {
    const { data, row } = fixture();
    mocks.limit.mockResolvedValue([{ data: { ...data, ...change } }]);
    expect(await verifyApprovalBridge(row)).toBe(false);
  });

  it('rejects a substituted card marker even with a valid notification signature', async () => {
    const { row } = fixture();
    expect(await verifyApprovalBridge({ ...row, detail: { bridge: { ...bridge, reason: 'changed' } } })).toBe(false);
  });

  it('rejects a recomputed hash that does not have a valid signature', async () => {
    const { fields, data, row } = fixture();
    const changed = { ...fields, detail: { ...fields.detail, bridge: { ...bridge, reason: 'changed' } } };
    const contentHash = computeApprovalContentHash(changed);
    mocks.limit.mockResolvedValue([{ data: { ...data, ...changed, contentHash } }]);
    expect(await verifyApprovalBridge({ ...row, detail: changed.detail, contentHash })).toBe(false);
  });

  it.each([null, {}, { publicKey: authCrypto.generateKeypair().publicKey }])('rejects unknown, missing or rotated signer keys: %j', async identity => {
    const { row } = fixture();
    mocks.resolve.mockResolvedValue(identity);
    expect(await verifyApprovalBridge(row)).toBe(false);
  });

  it.each([[], [{ data: null }], [{ data: {} }]])('fails closed on missing or malformed notification evidence: %j', async records => {
    const { row } = fixture();
    mocks.limit.mockResolvedValue(records);
    expect(await verifyApprovalBridge(row)).toBe(false);
  });

  it('fails closed if evidence or key resolution is unavailable', async () => {
    const { row } = fixture();
    mocks.limit.mockRejectedValueOnce(new Error('unavailable'));
    expect(await verifyApprovalBridge(row)).toBe(false);
    mocks.resolve.mockRejectedValueOnce(new Error('unavailable'));
    expect(await verifyApprovalBridge(row)).toBe(false);
  });
});
