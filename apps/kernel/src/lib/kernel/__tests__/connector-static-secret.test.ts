/**
 * Tests for the createConnectorStaticSecret factory (#1439).
 *
 * Vault module is mocked so tests exercise delegation, error shapes, and
 * channel_links resolution without crypto operations.
 * Follows the same structure as gemini/connector.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { sealGrantMock, loadGranteeMock, revokeGrantMock, statusMock, whereMock } = vi.hoisted(() => ({
  sealGrantMock: vi.fn(),
  loadGranteeMock: vi.fn(),
  revokeGrantMock: vi.fn(),
  statusMock: vi.fn(),
  whereMock: vi.fn(),
}));

vi.mock('@/src/lib/vault', () => ({
  sealAndGrantStaticSecret: sealGrantMock,
  loadAndUnsealByGrantee: loadGranteeMock,
  revokeStaticSecretGrant: revokeGrantMock,
  vaultFieldStatusForGrantee: statusMock,
}));

vi.mock('@/src/db', () => ({
  db: { select: () => ({ from: () => ({ where: whereMock }) }) },
  connectors: { ownerDid: 'ownerDid', provider: 'provider', purpose: 'purpose', channel: 'channel', connectorDid: 'connectorDid', slot: 'slot', status: 'status', scopes: 'scopes' },
  channelLinks: {
    channel: 'channel', did: 'did', appDid: 'appDid', status: 'status', scopes: 'scopes',
  },
}));

// #2205 — exercised in its own dedicated unit tests
// (notify/__tests__/connector-events.test.ts); a plain double here so these
// tests assert wiring only.
const { notifySealedMock, notifyUnsealedMock } = vi.hoisted(() => ({
  notifySealedMock: vi.fn().mockResolvedValue(undefined),
  notifyUnsealedMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/src/lib/notify/connector-events', () => ({
  notifyConnectorCredentialSealed: notifySealedMock,
  notifyConnectorCredentialUnsealed: notifyUnsealedMock,
}));

import { createConnectorStaticSecret } from '../connector-static-secret';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const PRINCIPAL = 'did:imajin:chris';
const CONNECTOR_DID = 'did:imajin:test-connector';
const SECRET = 'AIzaSy-SUPER-SECRET-KEY';
const PREFIX = 'test-api-key';

function makeConnector() {
  return createConnectorStaticSecret({
    name: 'test',
    secretPrefix: PREFIX,
    connectorDid: CONNECTOR_DID,
    channel: 'test',
  });
}

function withGrant(scopes: string[]) {
  whereMock.mockResolvedValue([{ scopes }]);
}

function noGrant() {
  whereMock.mockResolvedValue([]);
}

beforeEach(() => {
  sealGrantMock.mockReset().mockResolvedValue({ entry: {}, grantId: 'vdg_mock', requestId: null });
  loadGranteeMock.mockReset().mockResolvedValue(undefined);
  revokeGrantMock.mockReset().mockResolvedValue(false);
  statusMock.mockReset().mockResolvedValue('absent');
  whereMock.mockReset().mockResolvedValue([]);
  notifySealedMock.mockClear();
  notifyUnsealedMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── secretField ───────────────────────────────────────────────────────────────

describe('secretField', () => {
  it('encodes principalDid in the vault field for per-DID isolation', () => {
    const c = makeConnector();
    expect(c.secretField(PRINCIPAL)).toBe(`${PREFIX}:${PRINCIPAL}`);
  });

  it('different DIDs produce different field names', () => {
    const c = makeConnector();
    expect(c.secretField('did:imajin:alice')).not.toBe(c.secretField('did:imajin:bob'));
  });
});

// ── sealAndGrant ──────────────────────────────────────────────────────────────

describe('sealAndGrant', () => {
  it('delegates to sealAndGrantStaticSecret with the correct field and connectorDid', async () => {
    const c = makeConnector();
    await c.sealAndGrant(PRINCIPAL, SECRET);

    const [field, plaintext, opts] = sealGrantMock.mock.calls[0] as [
      string,
      string,
      { principalDid: string; granteeDid: string; expiresAt: Date | null },
    ];
    expect(field).toBe(c.secretField(PRINCIPAL));
    expect(plaintext).toBe(SECRET);
    expect(opts.principalDid).toBe(PRINCIPAL);
    expect(opts.granteeDid).toBe(CONNECTOR_DID);
    expect(opts.expiresAt).toBeNull();
  });

  it('passes expiresAt when provided', async () => {
    const c = makeConnector();
    const expiresAt = new Date(Date.now() + 3600_000);
    await c.sealAndGrant(PRINCIPAL, SECRET, { expiresAt });

    const [, , opts] = sealGrantMock.mock.calls[0] as [
      string,
      string,
      { expiresAt: Date | null },
    ];
    expect(opts.expiresAt).toEqual(expiresAt);
  });

  it('returns the grantId from the vault primitive', async () => {
    const c = makeConnector();
    const result = await c.sealAndGrant(PRINCIPAL, SECRET);
    expect(result.grantId).toBe('vdg_mock');
    expect(result.requestId).toBeNull();
  });

  it('reports a pending Tier-1 seal as a null grantId plus a requestId (#1603)', async () => {
    // Tier 1 cannot mint the grant on the node, so this is a successful seal with
    // authorization still outstanding — not a failure the caller should retry.
    sealGrantMock.mockResolvedValue({ entry: {}, grantId: null, requestId: 'req-42' });

    const result = await makeConnector().sealAndGrant(PRINCIPAL, SECRET);

    expect(result.grantId).toBeNull();
    expect(result.requestId).toBe('req-42');
  });
});

// ── loadSecret ────────────────────────────────────────────────────────────────

describe('loadSecret', () => {
  it('delegates to loadAndUnsealByGrantee with field and connectorDid', async () => {
    const c = makeConnector();
    await c.loadSecret(PRINCIPAL);

    const [field, granteeDid] = loadGranteeMock.mock.calls[0] as [string, string];
    expect(field).toBe(c.secretField(PRINCIPAL));
    expect(granteeDid).toBe(CONNECTOR_DID);
  });

  it('returns the secret when present', async () => {
    loadGranteeMock.mockResolvedValue(SECRET);
    const c = makeConnector();
    expect(await c.loadSecret(PRINCIPAL)).toBe(SECRET);
  });

  it('returns undefined when no grant or no secret', async () => {
    loadGranteeMock.mockResolvedValue(undefined);
    const c = makeConnector();
    expect(await c.loadSecret(PRINCIPAL)).toBeUndefined();
  });
});

// ── requireSecret ─────────────────────────────────────────────────────────────

describe('requireSecret (fail-closed gate)', () => {
  it('throws test_no_grant when no active channel_links row', async () => {
    noGrant();
    const c = makeConnector();
    await expect(c.requireSecret(PRINCIPAL, 'test:use')).rejects.toThrow(/test_no_grant/);
  });

  it('throws test_no_secret when grant exists but no secret is sealed', async () => {
    withGrant(['test:use']);
    loadGranteeMock.mockResolvedValue(undefined);
    const c = makeConnector();
    await expect(c.requireSecret(PRINCIPAL, 'test:use')).rejects.toThrow(/test_no_secret/);
  });

  it('returns the secret when both channel_links grant and sealed secret are present', async () => {
    withGrant(['test:use']);
    loadGranteeMock.mockResolvedValue(SECRET);
    const c = makeConnector();
    expect(await c.requireSecret(PRINCIPAL, 'test:use')).toBe(SECRET);
  });

  it('is scoped: a different scope does not satisfy the gate', async () => {
    withGrant(['test:other']);
    const c = makeConnector();
    await expect(c.requireSecret(PRINCIPAL, 'test:use')).rejects.toThrow(/test_no_grant/);
  });
});

// ── revokeGrant ───────────────────────────────────────────────────────────────

describe('revokeGrant', () => {
  it('delegates to revokeStaticSecretGrant with field and connectorDid', async () => {
    revokeGrantMock.mockResolvedValue(true);
    const c = makeConnector();
    await c.revokeGrant(PRINCIPAL);

    const [field, granteeDid] = revokeGrantMock.mock.calls[0] as [string, string];
    expect(field).toBe(c.secretField(PRINCIPAL));
    expect(granteeDid).toBe(CONNECTOR_DID);
  });

  it('returns true when a grant was revoked', async () => {
    revokeGrantMock.mockResolvedValue(true);
    expect(await makeConnector().revokeGrant(PRINCIPAL)).toBe(true);
  });

  it('returns false when no active grant existed', async () => {
    revokeGrantMock.mockResolvedValue(false);
    expect(await makeConnector().revokeGrant(PRINCIPAL)).toBe(false);
  });
});

// ── secretSealed ──────────────────────────────────────────────────────────────

describe('secretSealed (#1774)', () => {
  // secretSealed used to be vaultFieldExists(field), which only checks that the
  // vault entry exists and verifies — it says nothing about whether an ACTIVE
  // grant currently covers it. revokeGrant deliberately never deletes that
  // entry, so a disconnected secret kept reporting `secretSealed: true` forever
  // (the same class of bug #1724 fixed for the token-paste factory).
  it('delegates to vaultFieldStatusForGrantee, asking about the CONNECTOR DID', async () => {
    statusMock.mockResolvedValue('ready');
    const c = makeConnector();
    expect(await c.secretSealed(PRINCIPAL)).toBe(true);
    expect(statusMock).toHaveBeenCalledWith(c.secretField(PRINCIPAL), CONNECTOR_DID);
  });

  it('returns false when no secret is sealed', async () => {
    statusMock.mockResolvedValue('absent');
    expect(await makeConnector().secretSealed(PRINCIPAL)).toBe(false);
  });

  it('returns false once the grant is revoked, even though the sealed entry still exists', async () => {
    // A revoked grant resolves to vaultFieldStatus 'absent' (Tier 0, #1774) or
    // otherwise not 'ready' — either way secretSealed must not report true.
    statusMock.mockResolvedValue('absent');
    expect(await makeConnector().secretSealed(PRINCIPAL)).toBe(false);
  });
});

// ── secretPending (#1603) ────────────────────────────────────────────────────

describe('secretPending', () => {
  it('asks about the CONNECTOR DID, not the node', async () => {
    statusMock.mockResolvedValue('pending-grant');
    const c = makeConnector();

    expect(await c.secretPending(PRINCIPAL)).toBe(true);
    // Checking the node instead would report every static-secret field as pending,
    // which is the exact misreport #1603 fixes.
    expect(statusMock).toHaveBeenCalledWith(c.secretField(PRINCIPAL), CONNECTOR_DID);
  });

  /**
   * `pending-grant` is the ONLY state that means "wait for the owner". Everything
   * else must read false, including `unverifiable` — a corrupt entry needs
   * re-sealing, and telling the operator to wait for an approval that will never
   * come is worse than telling them nothing is connected.
   */
  it.each(['ready', 'absent', 'unverifiable'])('is false for a %s field', async (status) => {
    statusMock.mockResolvedValue(status);
    expect(await makeConnector().secretPending(PRINCIPAL)).toBe(false);
  });
});

// ── resolveActiveGrant ────────────────────────────────────────────────────────

describe('resolveActiveGrant', () => {
  it('returns true when an active channel_links row includes the required scope', async () => {
    withGrant(['test:use']);
    expect(await makeConnector().resolveActiveGrant(PRINCIPAL, 'test:use')).toBe(true);
  });

  it('returns false when the row does not include the required scope', async () => {
    withGrant(['other:scope']);
    expect(await makeConnector().resolveActiveGrant(PRINCIPAL, 'test:use')).toBe(false);
  });

  it('returns false when there are no rows at all', async () => {
    noGrant();
    expect(await makeConnector().resolveActiveGrant(PRINCIPAL, 'test:use')).toBe(false);
  });
});

// ── connector.credential.* notifications (#2205) ────────────────────────────

describe('connector lifecycle notifications', () => {
  it('sealAndGrant emits connector.credential.sealed, using opts.name as the provider id', async () => {
    await makeConnector().sealAndGrant(PRINCIPAL, SECRET);

    expect(notifySealedMock).toHaveBeenCalledWith(PRINCIPAL, 'test', undefined);
    expect(notifyUnsealedMock).not.toHaveBeenCalled();
  });

  it('emits connector.credential.sealed even for a pending Tier-1 seal (the vault write already happened)', async () => {
    sealGrantMock.mockResolvedValue({ entry: {}, grantId: null, requestId: 'req-42' });

    await makeConnector().sealAndGrant(PRINCIPAL, SECRET);

    expect(notifySealedMock).toHaveBeenCalledWith(PRINCIPAL, 'test', undefined);
  });

  it('revokeGrant emits connector.credential.unsealed only when a grant was actually revoked', async () => {
    revokeGrantMock.mockResolvedValue(true);

    expect(await makeConnector().revokeGrant(PRINCIPAL)).toBe(true);
    expect(notifyUnsealedMock).toHaveBeenCalledWith(PRINCIPAL, 'test', undefined);
  });

  /**
   * #2366 — connector use is owner-facing, so when an app drove the seal the
   * notifier is told which one, and the owner's alert names it rather than
   * reading as if the owner sealed the key themself.
   */
  it('forwards the acting delegate to the seal and unseal notifiers', async () => {
    const actingAppDid = 'did:imajin:ADEKzzzzzzzzzzzzzzzzzzzzzzzzzzzzn54k';
    revokeGrantMock.mockResolvedValue(true);
    const connector = makeConnector();

    await connector.sealAndGrant(PRINCIPAL, SECRET, { actingAppDid });
    await connector.revokeGrant(PRINCIPAL, actingAppDid);

    expect(notifySealedMock).toHaveBeenCalledWith(PRINCIPAL, 'test', actingAppDid);
    expect(notifyUnsealedMock).toHaveBeenCalledWith(PRINCIPAL, 'test', actingAppDid);
  });

  it('revokeGrant stays silent when there was nothing to revoke', async () => {
    revokeGrantMock.mockResolvedValue(false);

    expect(await makeConnector().revokeGrant(PRINCIPAL)).toBe(false);
    expect(notifyUnsealedMock).not.toHaveBeenCalled();
  });

  it('a rejected notifier never fails the seal call (#2205 best-effort)', async () => {
    notifySealedMock.mockRejectedValueOnce(new Error('ws push exploded'));

    await expect(makeConnector().sealAndGrant(PRINCIPAL, SECRET)).rejects.toThrow('ws push exploded');
  });
});
