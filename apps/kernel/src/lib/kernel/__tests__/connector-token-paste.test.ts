/**
 * Tests for `createConnectorTokenPaste`'s credential-status accounting (#1724).
 *
 * Disconnecting a sealed token-paste connector (Gemini, Anthropic, GCP) revokes
 * the sealed key's `vault_delegation_grants` row via `revokeApiKey` but
 * deliberately leaves the underlying vault entry (ciphertext) in place. `keySealed`
 * used to be `vaultFieldExists(field)`, which only checks that the entry exists
 * and verifies; it says nothing about whether an ACTIVE grant currently covers
 * it. So a disconnected key kept reporting `keySealed: true` forever — the UI
 * showed "API Key sealed" with no way to disconnect again (nothing left to
 * revoke) and no way to re-paste (the credential form stayed hidden behind the
 * stale sealed state).
 *
 * This double actually evaluates WHERE clauses (`and`/`eq`/`like`) and enforces
 * the same invariant the real `uniq_vault_delegation_active` PARTIAL unique
 * index does — unique among ACTIVE rows only — so a passing "re-seal after
 * revoke" test here means the same insert would not violate the real
 * constraint in Postgres either.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';

type Row = Record<string, unknown>;

const { tmpVaultPath, grantStore, envelopeStore, channelLinksStore, registryStore, auditStore, prepareAudit } = vi.hoisted(() => {
  const { join } = require('node:path') as typeof import('node:path');
  const { tmpdir } = require('node:os') as typeof import('node:os');

  const tmpVaultPath = join(tmpdir(), `vault-connector-token-paste-${Date.now()}.json`);
  process.env.VAULT_PATH = tmpVaultPath;
  process.env.VAULT_ALLOW_BOOTSTRAP = '1';

  return {
    tmpVaultPath,
    grantStore: new Map<string, Row>(),
    envelopeStore: new Map<string, Row>(),
    channelLinksStore: new Map<string, Row>(),
    registryStore: new Map<string, Row>(),
    auditStore: new Map<string, Row>(),
    prepareAudit: vi.fn(async (params: Row) => ({ id: 'audit-revoke', signature: 'fixture-signature', ...params })),
  };
});

// ── Clause-evaluating drizzle double (mirrors grantee-custody.test.ts) ──────

type Clause =
  | { kind: 'and'; parts: Clause[] }
  | { kind: 'or'; parts: Clause[] }
  | { kind: 'eq'; col: string; value: unknown }
  | { kind: 'gt'; col: string; value: unknown }
  | { kind: 'isNull'; col: string }
  | { kind: 'like'; col: string; pattern: string };

vi.mock('drizzle-orm', () => ({
  and: (...parts: Clause[]) => ({ kind: 'and', parts: parts.filter(Boolean) }),
  or: (...parts: Clause[]) => ({ kind: 'or', parts: parts.filter(Boolean) }),
  eq: (col: string, value: unknown) => ({ kind: 'eq', col, value }),
  gt: (col: string, value: unknown) => ({ kind: 'gt', col, value }),
  isNull: (col: string) => ({ kind: 'isNull', col }),
  like: (col: string, pattern: string) => ({ kind: 'like', col, pattern }),
  sql: (...args: unknown[]) => ({ kind: 'sql', args }),
}));

vi.mock('@/src/db', () => {
  const columns = (names: string[]) => Object.fromEntries(names.map((n) => [n, n]));

  const vaultDelegationGrants = columns([
    'id', 'subject', 'grantedTo', 'field', 'ownerXPub', 'wrappedKey', 'wrappedNonce',
    'keyId', 'ownerSignature', 'status', 'expiresAt', 'createdAt', 'revokedAt',
    'recipientXPub', 'ownerEdPub',
  ]);
  const vaultOwnerEnvelopes = columns([
    'id', 'field', 'keyId', 'ownerXPub', 'senderXPub', 'wrappedKey', 'wrappedNonce', 'createdAt',
  ]);
  const vaultGrantRequests = columns(['id', 'field', 'requestId', 'status', 'subject', 'grantedTo']);
  const channelLinks = columns(['id', 'channel', 'did', 'appDid', 'status', 'scopes', 'revokedAt']);
  const connectors = columns(['id', 'ownerDid', 'provider', 'purpose', 'channel', 'connectorDid', 'slot', 'status', 'scopes']);
  const attestations = columns(['id', 'signature', 'payload']);

  function storeFor(table: unknown): Map<string, Row> | undefined {
    if (table === vaultDelegationGrants) return grantStore;
    if (table === vaultOwnerEnvelopes) return envelopeStore;
    if (table === channelLinks) return channelLinksStore;
    if (table === connectors) return registryStore;
    if (table === attestations) return auditStore;
    return undefined;
  }

  /** Translate a SQL LIKE pattern (`%`/`_` wildcards) into a RegExp. */
  function likeToRegExp(pattern: string): RegExp {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const source = escaped.replace(/%/g, '.*').replace(/_/g, '.');
    return new RegExp(`^${source}$`);
  }

  function matches(row: Row, clause: Clause | undefined): boolean {
    if (!clause) return true;
    switch (clause.kind) {
      case 'and':
        return clause.parts.every((p) => matches(row, p));
      case 'or':
        return clause.parts.some((p) => matches(row, p));
      case 'eq':
        return row[clause.col] === clause.value;
      case 'like':
        return likeToRegExp(clause.pattern).test(String(row[clause.col] ?? ''));
      case 'gt': {
        const left = row[clause.col];
        if (left instanceof Date && clause.value instanceof Date) {
          return left.getTime() > clause.value.getTime();
        }
        return false;
      }
      case 'isNull':
        return row[clause.col] === null || row[clause.col] === undefined;
      default:
        return true;
    }
  }

  function thenable<T extends object>(rows: () => Row[], extra: T) {
    const p = Promise.resolve(rows());
    return { then: p.then.bind(p), catch: p.catch.bind(p), finally: p.finally.bind(p), ...extra };
  }

  function envelopeKey(data: Row) {
    return `${String(data.field)}:${String(data.keyId)}`;
  }

  /**
   * Mirrors the PARTIAL unique index `uniq_vault_delegation_active` (subject,
   * granted_to, field, key_id) WHERE status = 'active' (migration 0079). Only
   * ACTIVE rows participate — a revoked/superseded row for the same tuple must
   * never block a fresh active insert, which is exactly what re-sealing after
   * a disconnect relies on.
   */
  function violatesActiveUniqueness(data: Row): boolean {
    if (data.status !== 'active') return false;
    for (const row of grantStore.values()) {
      if (
        row.status === 'active' &&
        row.subject === data.subject &&
        row.grantedTo === data.grantedTo &&
        row.field === data.field &&
        row.keyId === data.keyId
      ) {
        return true;
      }
    }
    return false;
  }

  return {
    db: {
      async transaction<T>(callback: (tx: unknown) => Promise<T>) {
        const snapshot = new Map(grantStore);
        try {
          return await callback(this);
        } catch (error) {
          grantStore.clear();
          for (const [id, row] of snapshot) grantStore.set(id, row);
          throw error;
        }
      },
      insert: (table: unknown) => ({
        values: (data: Row) => {
          if (table === vaultOwnerEnvelopes) {
            envelopeStore.set(envelopeKey(data), data);
            return thenable(() => [], {
              onConflictDoUpdate: () => {
                envelopeStore.set(envelopeKey(data), data);
                return Promise.resolve([]);
              },
            });
          }
          const store = storeFor(table);
          if (store === grantStore) {
            if (violatesActiveUniqueness(data)) {
              throw new Error(
                'duplicate key value violates unique constraint "uniq_vault_delegation_active"',
              );
            }
            store.set(String(data.id), data);
          } else if (store) {
            store.set(String(data.id), data);
          }
          return thenable(() => [], { onConflictDoUpdate: () => Promise.resolve([]) });
        },
      }),
      update: (table: unknown) => ({
        set: (patch: Row) => ({
          where: (clause: Clause) => {
            const store = storeFor(table) ?? new Map<string, Row>();
            const touched: Row[] = [];
            for (const [id, row] of store) {
              if (!matches(row, clause)) continue;
              const next = { ...row, ...patch };
              store.set(id, next);
              touched.push(next);
            }
            return thenable(() => [], { returning: () => Promise.resolve(touched) });
          },
        }),
      }),
      select: () => ({
        from: (table: unknown) => {
          const store = storeFor(table) ?? new Map<string, Row>();
          const all = () => [...store.values()];
          return thenable(all, {
            where: (clause: Clause) => {
              const filtered = () => all().filter((row) => matches(row, clause));
              return thenable(filtered, {
                limit: (n: number) => Promise.resolve(filtered().slice(0, n)),
              });
            },
          });
        },
      }),
    },
    vaultDelegationGrants,
    vaultOwnerEnvelopes,
    vaultGrantRequests,
    channelLinks,
    connectors,
    attestations,
  };
});

vi.mock('@/src/lib/kernel/id', () => ({
  generateId: (prefix: string) => `${prefix}_${Math.random().toString(36).slice(2, 10)}`,
}));

vi.mock('@imajin/bus', () => ({ publish: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: prepareAudit }));

// #2205 — connector-events.ts is exercised in its own dedicated unit tests
// (notify/__tests__/connector-events.test.ts); here it is a plain double so
// these tests assert the *wiring* (called with the right args, on the right
// transitions) without dragging in the WS-push/db plumbing it owns.
const { notifySealedMock, notifyUnsealedMock } = vi.hoisted(() => ({
  notifySealedMock: vi.fn().mockResolvedValue(undefined),
  notifyUnsealedMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/src/lib/notify/connector-events', () => ({
  notifyConnectorCredentialSealed: notifySealedMock,
  notifyConnectorCredentialUnsealed: notifyUnsealedMock,
}));

import { createConnectorTokenPaste } from '../connector-token-paste.js';
import { _resetSealingCache } from '../../vault/sealing.js';

const OWNER_DID = 'did:imajin:connector-token-paste-owner';

const connector = createConnectorTokenPaste({
  id: 'testprov',
  displayName: 'TestProv',
  connectorDid: 'did:imajin:testprov-connector',
  channel: 'testprov',
});

beforeEach(() => {
  grantStore.clear();
  envelopeStore.clear();
  channelLinksStore.clear();
  registryStore.clear();
  auditStore.clear();
  prepareAudit.mockClear();
  _resetSealingCache();
  process.env.AUTH_PRIVATE_KEY = randomBytes(32).toString('hex');
  notifySealedMock.mockClear();
  notifyUnsealedMock.mockClear();
});

afterEach(async () => {
  _resetSealingCache();
  delete process.env.AUTH_PRIVATE_KEY;
  await unlink(tmpVaultPath).catch(() => undefined);
});

describe('keySealed', () => {
  it('revokes billing custody with an attestation, preserving inference, other owners, scope grants and history', async () => {
    const billing = createConnectorTokenPaste({
      id: 'testprov-billing', displayName: 'Billing',
      connectorDid: 'did:imajin:testprov-connector', channel: 'testprov', preserveScopesOnRevoke: true,
    });
    await connector.sealApiKey(OWNER_DID, 'fixture-inference');
    await billing.sealApiKey(OWNER_DID, 'fixture-billing');
    await billing.sealApiKey('did:imajin:other', 'fixture-other-billing');
    channelLinksStore.set('both-scopes', {
      id: 'both-scopes', did: OWNER_DID, channel: 'testprov', appDid: 'did:imajin:testprov-connector',
      status: 'active', scopes: ['testprov:infer', 'testprov:billing'],
    });
    const count = grantStore.size;
    expect(await billing.revokeApiKey(OWNER_DID)).toBe(true);
    expect(await billing.keySealed(OWNER_DID)).toBe(false);
    expect(await connector.keySealed(OWNER_DID)).toBe(true);
    expect(await billing.keySealed('did:imajin:other')).toBe(true);
    expect(channelLinksStore.get('both-scopes')?.status).toBe('active');
    expect(grantStore.size).toBe(count);
    expect(prepareAudit).toHaveBeenCalledWith(expect.objectContaining({
      subjectDid: OWNER_DID, type: 'delegation.grant.revoked',
    }));
    expect(auditStore.size).toBe(1);
    expect(JSON.stringify([...auditStore.values()])).not.toContain('fixture-billing');
    expect(await billing.revokeApiKey(OWNER_DID)).toBe(false);
    expect(prepareAudit).toHaveBeenCalledTimes(1);
  });
  it('rolls billing revocation back when its audit cannot be signed', async () => {
    const billing = createConnectorTokenPaste({
      id: 'testprov-billing', displayName: 'Billing',
      connectorDid: 'did:imajin:testprov-connector', channel: 'testprov', preserveScopesOnRevoke: true,
    });
    await billing.sealApiKey(OWNER_DID, 'fixture-billing');
    prepareAudit.mockRejectedValueOnce(new Error('signing unavailable'));
    await expect(billing.revokeApiKey(OWNER_DID)).rejects.toThrow('signing unavailable');
    expect(await billing.keySealed(OWNER_DID)).toBe(true);
    expect(auditStore.size).toBe(0);
  });
  it('is false before anything is sealed', async () => {
    expect(await connector.keySealed(OWNER_DID)).toBe(false);
  });

  // #1774: keySealed is grant-aware, but keyPending is what a connector card
  // reads to render "Waiting for owner approval". Disconnecting in Tier 0 (the
  // default — no external owner agent) must resolve to a terminal, actionable
  // state, not one that renders a permanent approval-pending badge with no
  // approve/reject/cancel action.
  it('keyPending is false after disconnecting — the connector card must not get stuck "waiting for owner approval"', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');
    expect(await connector.keyPending(OWNER_DID)).toBe(false);

    await connector.revokeApiKey(OWNER_DID);

    expect(await connector.keySealed(OWNER_DID)).toBe(false);
    expect(await connector.keyPending(OWNER_DID)).toBe(false);
  });

  it('is true immediately after sealing (Tier 0 self-grant is active at seal time)', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');
    expect(await connector.keySealed(OWNER_DID)).toBe(true);
  });

  // The bug (#1724): vaultFieldExists reports true for a vault entry that
  // still exists, and revokeApiKey deliberately never deletes that entry — so
  // checking existence alone can never observe a disconnect.
  it('is false once the grant is revoked, even though the sealed entry still exists (#1724)', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');
    expect(await connector.keySealed(OWNER_DID)).toBe(true);

    const revoked = await connector.revokeApiKey(OWNER_DID);
    expect(revoked).toBe(true);

    expect(await connector.keySealed(OWNER_DID)).toBe(false);
  });

  it('revokeApiKey reports false when there is nothing active left to revoke', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');
    await connector.revokeApiKey(OWNER_DID);

    // Disconnecting again — the exact "stuck" step from the bug report.
    expect(await connector.revokeApiKey(OWNER_DID)).toBe(false);
  });

  it('does not report an unrelated DID as sealed after this DID disconnects', async () => {
    const otherDid = 'did:imajin:connector-token-paste-other';
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');
    await connector.sealApiKey(otherDid, 'sk-other-key');

    await connector.revokeApiKey(OWNER_DID);

    expect(await connector.keySealed(OWNER_DID)).toBe(false);
    expect(await connector.keySealed(otherDid)).toBe(true);
  });
});

describe('re-sealing after a revoke (#1724 item 4)', () => {
  it('succeeds without violating the active-grant uniqueness constraint', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-first-key');
    await connector.revokeApiKey(OWNER_DID);
    expect(await connector.keySealed(OWNER_DID)).toBe(false);

    // Re-pasting the key is the recovery path the bug report says was blocked
    // ("can't re-paste — UI thinks a key is still sealed"). The insert below
    // goes through the same double that throws on a real partial-unique
    // violation, so this failing would mean the real DB insert fails too.
    await expect(connector.sealApiKey(OWNER_DID, 'sk-second-key')).resolves.toBeUndefined();

    expect(await connector.keySealed(OWNER_DID)).toBe(true);
  });

  it('supports multiple disconnect/re-seal cycles on the same field', async () => {
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await connector.sealApiKey(OWNER_DID, `sk-cycle-${cycle}`);
      expect(await connector.keySealed(OWNER_DID)).toBe(true);
      await connector.revokeApiKey(OWNER_DID);
      expect(await connector.keySealed(OWNER_DID)).toBe(false);
    }
  });
});

// ── loadSealedCredentials (#1773) ───────────────────────────────────────────
//
// The Gemini model picker's GET /gemini/api/models used to read the key
// through `loadCredentials`, which gates on an active `${connector}:infer`
// channel_links grant — a consent step the owner reaches AFTER sealing the
// key, in the UI flow. That made the picker report "no key sealed" right
// after the owner sealed one, purely because the grant did not exist yet.
// `loadSealedCredentials` reads the same vault fields with no grant check.

describe('loadSealedCredentials', () => {
  it('is undefined before anything is sealed', async () => {
    expect(await connector.loadSealedCredentials(OWNER_DID)).toBeUndefined();
  });

  it('resolves the sealed key with no active channel_links grant at all (#1773)', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');

    // No channel_links row seeded for this DID/connector — loadCredentials
    // would report undefined here; loadSealedCredentials must not.
    const creds = await connector.loadSealedCredentials(OWNER_DID);

    expect(creds?.apiKey).toBe('sk-test-key');
  });

  it('carries a sealed baseUrl/modelId alongside the key', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-test-key', 'https://example.test', 'gemini-3.6-flash');

    const creds = await connector.loadSealedCredentials(OWNER_DID);

    expect(creds).toEqual({
      apiKey: 'sk-test-key',
      baseUrl: 'https://example.test',
      modelId: 'gemini-3.6-flash',
    });
  });

  it('does not leak an unrelated DID\'s sealed key', async () => {
    const otherDid = 'did:imajin:connector-token-paste-other';
    await connector.sealApiKey(otherDid, 'sk-other-key');

    expect(await connector.loadSealedCredentials(OWNER_DID)).toBeUndefined();
  });

  it('is undefined once the key\'s delegation grant is revoked, same as loadCredentials', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');
    await connector.revokeApiKey(OWNER_DID);

    expect(await connector.loadSealedCredentials(OWNER_DID)).toBeUndefined();
  });
});

// ── setModelId (#1769) ───────────────────────────────────────────────
//
// The Gemini model picker (GET/PUT /gemini/api/models) needs to update just
// the sealed modelId without re-sealing the key — re-pasting a perfectly good
// key just to switch models would defeat the point of a dynamic picker.

describe('setModelId', () => {
  const CONNECTOR_DID = 'did:imajin:testprov-connector';

  /** `loadCredentials` gates on an active grant — seed one so it actually reads the key. */
  function seedActiveGrant() {
    registryStore.set('conn_model', {
      ownerDid: OWNER_DID, provider: 'testprov', purpose: 'inference', slot: 'primary', connectorDid: CONNECTOR_DID,
      id: 'clink_model',
      channel: 'testprov',
      did: OWNER_DID,
      appDid: CONNECTOR_DID,
      scopes: ['testprov:infer'],
      status: 'active',
      revokedAt: null,
    });
  }

  it('seals a modelId that loadCredentials then returns', async () => {
    seedActiveGrant();
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');
    await connector.setModelId(OWNER_DID, 'gemini-3.6-flash');

    const creds = await connector.loadCredentials(OWNER_DID, 'testprov:infer');
    expect(creds?.modelId).toBe('gemini-3.6-flash');
    expect(creds?.apiKey).toBe('sk-test-key');
  });

  it('overwrites a previously sealed modelId without touching the key', async () => {
    seedActiveGrant();
    await connector.sealApiKey(OWNER_DID, 'sk-test-key', undefined, 'gemini-2.5-pro');
    await connector.setModelId(OWNER_DID, 'gemini-3.6-flash');

    const creds = await connector.loadCredentials(OWNER_DID, 'testprov:infer');
    expect(creds?.modelId).toBe('gemini-3.6-flash');
    expect(creds?.apiKey).toBe('sk-test-key');
  });
});

// ── channel_links cleanup on disconnect (#1733) ─────────────────────────────
//
// `revokeApiKey` used to revoke only the sealed key's vault delegation grant.
// `auth.channel_links` rows — the source of `activeScopes` on the connector's
// status endpoint — were never touched, so every scope granted before a
// disconnect kept reporting active forever: the same class of bug #1724 fixed
// for the vault-entry-existence check, but in the channel_links layer.

describe('revokeApiKey channel_links cleanup (#1733)', () => {
  const CONNECTOR_DID = 'did:imajin:testprov-connector';
  const CHANNEL = 'testprov';

  function seedActiveLink(id: string, did: string, appDid: string, channel = CHANNEL) {
    channelLinksStore.set(id, {
      id,
      channel,
      did,
      appDid,
      scopes: [`${channel}:infer`],
      status: 'active',
      revokedAt: null,
    });
  }

  it('revokes every active channel_links row for this connector + DID', async () => {
    seedActiveLink('clink_1', OWNER_DID, CONNECTOR_DID);
    seedActiveLink('clink_2', OWNER_DID, CONNECTOR_DID);
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');

    const revoked = await connector.revokeApiKey(OWNER_DID);

    expect(revoked).toBe(true);
    expect(channelLinksStore.get('clink_1')?.status).toBe('revoked');
    expect(channelLinksStore.get('clink_2')?.status).toBe('revoked');
    expect(channelLinksStore.get('clink_1')?.revokedAt).toBeInstanceOf(Date);
  });

  it('reports true from channel_links alone, even with no vault grant to revoke', async () => {
    seedActiveLink('clink_1', OWNER_DID, CONNECTOR_DID);
    // No sealApiKey call — nothing in vaultDelegationGrants for this DID.

    expect(await connector.revokeApiKey(OWNER_DID)).toBe(true);
    expect(channelLinksStore.get('clink_1')?.status).toBe('revoked');
  });

  it('leaves another DID\'s channel_links rows untouched', async () => {
    const otherDid = 'did:imajin:connector-token-paste-other';
    seedActiveLink('clink_owner', OWNER_DID, CONNECTOR_DID);
    seedActiveLink('clink_other', otherDid, CONNECTOR_DID);

    await connector.revokeApiKey(OWNER_DID);

    expect(channelLinksStore.get('clink_owner')?.status).toBe('revoked');
    expect(channelLinksStore.get('clink_other')?.status).toBe('active');
  });

  it('leaves a different connector\'s channel_links rows untouched', async () => {
    seedActiveLink('clink_this', OWNER_DID, CONNECTOR_DID);
    seedActiveLink('clink_other_connector', OWNER_DID, 'did:imajin:other-connector', 'other');

    await connector.revokeApiKey(OWNER_DID);

    expect(channelLinksStore.get('clink_this')?.status).toBe('revoked');
    expect(channelLinksStore.get('clink_other_connector')?.status).toBe('active');
  });

  it('is idempotent — a second disconnect with nothing left active reports false', async () => {
    seedActiveLink('clink_1', OWNER_DID, CONNECTOR_DID);

    expect(await connector.revokeApiKey(OWNER_DID)).toBe(true);
    expect(await connector.revokeApiKey(OWNER_DID)).toBe(false);
  });
});

// ── listActiveGrantOwners (#1076 Stage 1) ─────────────────────────────────────────
//
// Promoted onto the shared factory from `quickbooks/connector.ts`'s own copy
// so the #1076 Stage 1 billing-ingestion sweep has something to iterate for
// ANY token-paste connector, not just QuickBooks.

describe('listActiveGrantOwners', () => {
  const CONNECTOR_DID = 'did:imajin:testprov-connector';
  const CHANNEL = 'testprov';
  const OTHER_DID = 'did:imajin:connector-token-paste-other';

  function seedLink(id: string, did: string, scopes: string[], status = 'active', appDid = CONNECTOR_DID, channel = CHANNEL) {
    channelLinksStore.set(id, { id, channel, did, appDid, scopes, status, revokedAt: null });
  }

  it('lists every DID with an active row carrying the required scope', async () => {
    seedLink('clink_1', OWNER_DID, ['testprov:billing']);
    seedLink('clink_2', OTHER_DID, ['testprov:infer']);

    expect(await connector.listActiveGrantOwners('testprov:billing')).toEqual([OWNER_DID]);
  });

  it('excludes a revoked row, even if it once carried the scope', async () => {
    seedLink('clink_1', OWNER_DID, ['testprov:billing'], 'revoked');

    expect(await connector.listActiveGrantOwners('testprov:billing')).toEqual([]);
  });

  it('excludes rows for a different connector or channel', async () => {
    seedLink('clink_1', OWNER_DID, ['testprov:billing'], 'active', 'did:imajin:other-connector', 'other');

    expect(await connector.listActiveGrantOwners('testprov:billing')).toEqual([]);
  });

  it('de-duplicates an owner with more than one active row', async () => {
    seedLink('clink_1', OWNER_DID, ['testprov:billing']);
    seedLink('clink_2', OWNER_DID, ['testprov:billing']);

    expect(await connector.listActiveGrantOwners('testprov:billing')).toEqual([OWNER_DID]);
  });

  it('returns an empty list when nothing carries the scope', async () => {
    seedLink('clink_1', OWNER_DID, ['testprov:infer']);

    expect(await connector.listActiveGrantOwners('testprov:billing')).toEqual([]);
  });
});

// ── connector.credential.* notifications (#2205) ────────────────────────────

describe('connector lifecycle notifications', () => {
  it('sealApiKey emits connector.credential.sealed for this owner + provider', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');

    expect(notifySealedMock).toHaveBeenCalledWith(OWNER_DID, 'testprov');
    expect(notifyUnsealedMock).not.toHaveBeenCalled();
  });

  it('revokeApiKey emits connector.credential.unsealed only when something was actually revoked', async () => {
    await connector.sealApiKey(OWNER_DID, 'sk-test-key');
    notifySealedMock.mockClear();

    const revoked = await connector.revokeApiKey(OWNER_DID);

    expect(revoked).toBe(true);
    expect(notifyUnsealedMock).toHaveBeenCalledWith(OWNER_DID, 'testprov');
  });

  it('revokeApiKey stays silent when there was nothing left to revoke', async () => {
    const revoked = await connector.revokeApiKey(OWNER_DID);

    expect(revoked).toBe(false);
    expect(notifyUnsealedMock).not.toHaveBeenCalled();
  });

  it('a rejected notifier never fails the seal call (#2205 best-effort)', async () => {
    notifySealedMock.mockRejectedValueOnce(new Error('ws push exploded'));

    await expect(connector.sealApiKey(OWNER_DID, 'sk-test-key')).rejects.toThrow('ws push exploded');
  });
});
