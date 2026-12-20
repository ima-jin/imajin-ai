import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── scope-manifest-core unit tests ──────────────────────────────────────────
//
// Tests the shared connector scope-manifest logic: YAML builder, asset lookup,
// active-scopes reader, consent-grant sync, and publish orchestration. The
// connector wrappers (GitHub, Discord) are tested separately for their specific
// descriptor values; the logic itself is tested here once.

type Row = Record<string, unknown>;

const CONNECTOR_DID = 'did:imajin:test-connector';
const CHANNEL = 'testchannel';
const syncRegistryScopes = vi.hoisted(() => vi.fn());
vi.mock('../connector-registry-store', () => ({ syncConnectorRegistrationScopes: syncRegistryScopes }));

const h = vi.hoisted(() => {
  const state: { assetRows: Row[]; channelRows: Row[]; consentRows: Row[] } = {
    assetRows: [], channelRows: [], consentRows: [],
  };

  const F = {
    assets: { id: 'id', ownerDid: 'ownerDid', status: 'status', metadata: 'metadata' },
    channelLinks: { slot: 'slot', id: 'id', channel: 'channel', channelUid: 'channelUid', did: 'did', appDid: 'appDid', status: 'status', scopes: 'scopes', revokedAt: 'revokedAt', createdAt: 'createdAt' },
    consentGrants: {
      id: 'id', subject: 'subject', grantedTo: 'grantedTo', purpose: 'purpose',
      allowedFields: 'allowedFields', mode: 'mode', status: 'status',
      consentRef: 'consentRef', updatedAt: 'updatedAt',
    },
  };

  type Pred = { op: string; col?: string; val?: unknown; preds?: Pred[] };
  const match = (row: Row, pred: Pred | undefined): boolean => {
    if (!pred) return true;
    switch (pred.op) {
      case 'slot': return ((row.metadata as Row)?.slot ?? 'primary') === pred.val;
      case 'eq': return (pred.col === 'slot' ? row.slot ?? 'primary' : row[pred.col as string]) === pred.val;
      case 'ne': return row[pred.col as string] !== pred.val;
      case 'and': return (pred.preds ?? []).every((p) => match(row, p));
      case 'like': {
        const prefix = String(pred.val).replace(/%$/, '');
        return typeof row[pred.col as string] === 'string' && (row[pred.col as string] as string).startsWith(prefix);
      }
      default: return true;
    }
  };

  const resolve = (table: unknown, pred: Pred | undefined): Row[] => {
    if (table === F.assets) return state.assetRows.filter((r) => match(r, pred));
    if (table === F.channelLinks) return state.channelRows.filter((r) => match(r, pred));
    if (table === F.consentGrants) return state.consentRows.filter((r) => match(r, pred));
    return [];
  };

  const updateCalls: Array<{ table: unknown; set: Row; pred: Pred }> = [];
  const insertCalls: Array<{ table: unknown; values: Row }> = [];

  const db = {
    select: (_proj?: unknown) => ({
      from: (table: unknown) => ({
        where: (pred: Pred) => {
          const run = () => Promise.resolve(resolve(table, pred));
          return { limit: (_n: number) => run(), then: (f: any, r: any) => run().then(f, r) };
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (v: Row) => {
        insertCalls.push({ table, values: v });
        if (table === F.consentGrants) state.consentRows.push({ ...v });
        return {
          onConflictDoUpdate: ({ set }: { set: Row }) => {
            if (table === F.channelLinks) {
              const key = `${v.channel}|${v.channelUid}|${v.appDid}`;
              const existing = state.channelRows.find(
                (r) => `${r.channel}|${r.channelUid}|${r.appDid}` === key,
              );
              if (existing) Object.assign(existing, set);
              else state.channelRows.push({ ...v });
            }
            return Promise.resolve();
          },
        };
      },
    }),
    update: (table: unknown) => ({
      set: (v: Row) => ({
        where: (pred: Pred) => {
          updateCalls.push({ table, set: v, pred });
          if (table === F.assets) for (const r of state.assetRows) if (match(r, pred)) Object.assign(r, v);
          if (table === F.consentGrants) for (const r of state.consentRows) if (match(r, pred)) Object.assign(r, v);
          if (table === F.channelLinks) for (const r of state.channelRows) if (match(r, pred)) Object.assign(r, v);
          return Promise.resolve();
        },
      }),
    }),
  };

  return { state, F, db, updateCalls, insertCalls };
});

describe('connection slot manifests', () => {
  it('resolves legacy unlabelled metadata only as primary', async () => {
    h.state.assetRows = [assetRow()];
    expect((await findConnectorManifestAsset(OWNER, CONNECTOR_DID))?.id).toBe(ASSET_ID);
    expect(await findConnectorManifestAsset(OWNER, CONNECTOR_DID, 'work')).toBeNull();
  });

  it('publishes a distinct asset, metadata, content and grant rows for work without touching primary', async () => {
    h.state.assetRows = [assetRow()];
    h.state.channelRows = [{
      id: 'legacy', channel: CHANNEL, channelUid: `${ASSET_ID}#test:read`,
      did: OWNER, appDid: CONNECTOR_DID, scopes: ['test:read'], status: 'active',
    }];
    mockCreate.mockResolvedValue({ asset: assetRow({ id: 'asset_work' }) });
    const id = await publishConnectorScopeManifest(publishOpts({ slot: 'work' }));
    expect(id).toBe('asset_work');
    expect(mockCreate.mock.calls[0][0].filename).toBe('test-manifest-work.md');
    expect(mockUpdate.mock.calls[0][0].content).toContain('slot: work');
    expect(h.updateCalls.find((call) => call.table === h.F.assets)?.set.metadata)
      .toMatchObject({ slot: 'work' });
    expect(h.state.channelRows.find((row) => row.id === 'legacy')?.status).toBe('active');
    expect(h.state.channelRows.find((row) => row.slot === 'work'))
      .toMatchObject({ channelUid: 'asset_work#test:read', scopes: ['test:read'] });
    h.state.assetRows.push(assetRow({ id: 'asset_work', metadata: { kind: 'scope-manifest', connector: CONNECTOR_DID, slot: 'work' } }));
    await publishConnectorScopeManifest(publishOpts({ slot: 'work', scopes: [] }));
    expect(h.state.channelRows.find((row) => row.slot === 'work')?.status).toBe('revoked');
    expect(await readActiveConnectorScopes(OWNER, CHANNEL, CONNECTOR_DID)).toEqual(['test:read']);
    expect(await readActiveConnectorScopes(OWNER, CHANNEL, CONNECTOR_DID, 'work')).toEqual([]);
  });
});

vi.mock('@/src/db', () => ({
  db: h.db, assets: h.F.assets, channelLinks: h.F.channelLinks, consentGrants: h.F.consentGrants,
}));
vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ op: 'eq', col, val }),
  ne: (col: unknown, val: unknown) => ({ op: 'ne', col, val }),
  and: (...preds: unknown[]) => ({ op: 'and', preds }),
  like: (col: unknown, val: unknown) => ({ op: 'like', col, val }),
  sql: Object.assign((strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.join('').includes('COALESCE')
      ? { op: 'slot', val: values.at(-1) }
      : { op: 'sql' }, {}),
}));
vi.mock('@imajin/logger', () => ({
  createLogger: vi.fn(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() })),
}));
vi.mock('@/src/lib/kernel/id', () => ({ generateId: (p: string) => `${p}_test` }));
const { mockCreate, mockUpdate } = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockUpdate: vi.fn(),
}));
vi.mock('@/src/lib/media/create-asset', () => ({ createAsset: mockCreate }));
vi.mock('@/src/lib/media/update-asset', () => ({ updateAssetContent: mockUpdate }));
vi.mock('@/src/lib/media/folders', () => ({
  addAssetToGrantsFolder: vi.fn().mockResolvedValue(undefined),
  getOrCreateSystemFolder: vi.fn().mockResolvedValue('folder_test'),
}));

import {
  buildConnectorManifestContent,
  findConnectorManifestAsset,
  readActiveConnectorScopes,
  syncConnectorConsentGrants,
  publishConnectorScopeManifest,
  connectorConsentRef,
  listExternalScopeGrantees,
  countExternalScopeGrantees,
  type ConnectorScopeDescriptor,
} from '../scope-manifest-core';

const OWNER = 'did:imajin:owner';
const ASSET_ID = 'asset_core_test';

const DESCRIPTORS: Record<string, ConnectorScopeDescriptor> = {
  'test:read':  { verb: 'read',  surface: 'items', label: 'Read items',  release: { discloses_others: false, sensitive: false } },
  'test:write': { verb: 'write', surface: 'items', label: 'Write items', release: { discloses_others: false, sensitive: false, release: 'on-consent', viewer: CONNECTOR_DID } },
};

function assetRow(overrides: Partial<Row> = {}): Row {
  return { id: ASSET_ID, ownerDid: OWNER, status: 'active', metadata: { kind: 'scope-manifest', connector: CONNECTOR_DID }, ...overrides };
}

function consentRow(scope: string, status = 'active'): Row {
  return { id: `cg_${scope}`, subject: OWNER, grantedTo: CONNECTOR_DID, purpose: 'document.projection', allowedFields: [scope], status, consentRef: `${ASSET_ID}:${scope}` };
}

beforeEach(() => {
  syncRegistryScopes.mockReset().mockResolvedValue(undefined);
  h.state.assetRows = [];
  h.state.channelRows = [];
  h.state.consentRows = [];
  h.updateCalls.length = 0;
  h.insertCalls.length = 0;
  mockCreate.mockReset();
  mockUpdate.mockReset();
  mockUpdate.mockResolvedValue({ ok: true, asset: assetRow() });
});

// ── buildConnectorManifestContent ─────────────────────────────────────────────

describe('buildConnectorManifestContent', () => {
  it('includes connector DID, channel, and kind header', () => {
    const c = buildConnectorManifestContent(CONNECTOR_DID, CHANNEL, DESCRIPTORS, ['test:read']);
    expect(c).toContain(`connector: "${CONNECTOR_DID}"`);
    expect(c).toContain(`channel: ${CHANNEL}`);
    expect(c).toContain('kind: scope-manifest');
  });

  it('only includes requested scopes', () => {
    const c = buildConnectorManifestContent(CONNECTOR_DID, CHANNEL, DESCRIPTORS, ['test:read']);
    expect(c).toContain('"test:read":');
    expect(c).not.toContain('"test:write":');
  });

  it('drops unknown scope names', () => {
    const c = buildConnectorManifestContent(CONNECTOR_DID, CHANNEL, DESCRIPTORS, ['test:read', 'test:unknown']);
    expect(c).not.toContain('"test:unknown":');
  });

  it('emits on-consent release with viewer', () => {
    const c = buildConnectorManifestContent(CONNECTOR_DID, CHANNEL, DESCRIPTORS, ['test:write']);
    expect(c).toContain('release: on-consent');
    expect(c).toContain(`viewer: "${CONNECTOR_DID}"`);
  });

  it('produces valid YAML frontmatter delimiters', () => {
    const lines = buildConnectorManifestContent(CONNECTOR_DID, CHANNEL, DESCRIPTORS, ['test:read']).split('\n');
    expect(lines[0]).toBe('---');
    expect(lines.indexOf('---', 1)).toBeGreaterThan(1);
  });
});

// ── findConnectorManifestAsset ────────────────────────────────────────────────

describe('findConnectorManifestAsset', () => {
  it('returns null when no asset exists', async () => {
    expect(await findConnectorManifestAsset(OWNER, CONNECTOR_DID)).toBeNull();
  });

  it('returns the matching asset', async () => {
    h.state.assetRows = [assetRow()];
    expect((await findConnectorManifestAsset(OWNER, CONNECTOR_DID))?.id).toBe(ASSET_ID);
  });

  it('does not return assets for a different owner', async () => {
    h.state.assetRows = [assetRow({ ownerDid: 'other' })];
    expect(await findConnectorManifestAsset(OWNER, CONNECTOR_DID)).toBeNull();
  });

  it('does not return deleted assets', async () => {
    h.state.assetRows = [assetRow({ status: 'deleted' })];
    expect(await findConnectorManifestAsset(OWNER, CONNECTOR_DID)).toBeNull();
  });
});

// ── readActiveConnectorScopes ─────────────────────────────────────────────────

describe('readActiveConnectorScopes', () => {
  it('returns empty when no rows', async () => {
    expect(await readActiveConnectorScopes(OWNER, CHANNEL, CONNECTOR_DID)).toEqual([]);
  });

  it('returns active scopes', async () => {
    h.state.channelRows = [
      { channel: CHANNEL, did: OWNER, appDid: CONNECTOR_DID, scopes: ['test:read'], status: 'active' },
    ];
    expect(await readActiveConnectorScopes(OWNER, CHANNEL, CONNECTOR_DID)).toEqual(['test:read']);
  });

  it('excludes revoked rows', async () => {
    h.state.channelRows = [
      { channel: CHANNEL, did: OWNER, appDid: CONNECTOR_DID, scopes: ['test:read'], status: 'revoked' },
    ];
    expect(await readActiveConnectorScopes(OWNER, CHANNEL, CONNECTOR_DID)).toEqual([]);
  });

  // #2308: an MCP/OAuth client (Claude, MCP Inspector, ...) that requests one
  // of this connector's scopes at /oauth/authorize gets its own per-client
  // row (#1804/#1695), attributed to ITS OWN appDid — never the connector's.
  // That row must never be read back as the connector's own scope-manifest
  // grant, even though it shares the same channel and scope name.
  it('excludes a per-client (MCP/OAuth) grant row for a different appDid, even when channel and scope match', async () => {
    h.state.channelRows = [
      { channel: CHANNEL, did: OWNER, appDid: 'did:imajin:mcp-client-claude', scopes: ['test:read'], status: 'active' },
    ];
    expect(await readActiveConnectorScopes(OWNER, CHANNEL, CONNECTOR_DID)).toEqual([]);
  });
});

// ── listExternalScopeGrantees / countExternalScopeGrantees (#2308) ───────────

describe('listExternalScopeGrantees', () => {
  it('returns empty when there are no rows', async () => {
    expect(await listExternalScopeGrantees(OWNER, CHANNEL, CONNECTOR_DID)).toEqual([]);
  });

  it('excludes the connector\'s own scope-manifest grant', async () => {
    h.state.channelRows = [
      { channel: CHANNEL, did: OWNER, appDid: CONNECTOR_DID, scopes: ['test:read'], status: 'active' },
    ];
    expect(await listExternalScopeGrantees(OWNER, CHANNEL, CONNECTOR_DID)).toEqual([]);
  });

  it('includes an MCP/OAuth client\'s own per-client grant', async () => {
    h.state.channelRows = [
      { channel: CHANNEL, did: OWNER, appDid: 'did:imajin:mcp-client-claude', scopes: ['test:read', 'test:write'], status: 'active' },
    ];
    expect(await listExternalScopeGrantees(OWNER, CHANNEL, CONNECTOR_DID)).toEqual([
      { appDid: 'did:imajin:mcp-client-claude', scopes: ['test:read', 'test:write'] },
    ]);
  });

  it('excludes revoked external rows', async () => {
    h.state.channelRows = [
      { channel: CHANNEL, did: OWNER, appDid: 'did:imajin:mcp-client-claude', scopes: ['test:read'], status: 'revoked' },
    ];
    expect(await listExternalScopeGrantees(OWNER, CHANNEL, CONNECTOR_DID)).toEqual([]);
  });

  it('excludes rows for a different owner or a different channel', async () => {
    h.state.channelRows = [
      { channel: CHANNEL, did: 'did:imajin:someone-else', appDid: 'did:imajin:mcp-client-claude', scopes: ['test:read'], status: 'active' },
      { channel: 'other-channel', did: OWNER, appDid: 'did:imajin:mcp-client-claude', scopes: ['test:read'], status: 'active' },
    ];
    expect(await listExternalScopeGrantees(OWNER, CHANNEL, CONNECTOR_DID)).toEqual([]);
  });
});

describe('countExternalScopeGrantees', () => {
  it('is 0 when there are no external grantees', async () => {
    h.state.channelRows = [
      { channel: CHANNEL, did: OWNER, appDid: CONNECTOR_DID, scopes: ['test:read'], status: 'active' },
    ];
    expect(await countExternalScopeGrantees(OWNER, CHANNEL, CONNECTOR_DID)).toBe(0);
  });

  it('counts DISTINCT external appDids, not rows', async () => {
    h.state.channelRows = [
      { channel: CHANNEL, did: OWNER, appDid: 'did:imajin:mcp-client-claude', scopes: ['test:read'], status: 'active' },
      { channel: CHANNEL, did: OWNER, appDid: 'did:imajin:mcp-client-claude', scopes: ['test:write'], status: 'active' },
      { channel: CHANNEL, did: OWNER, appDid: 'did:imajin:mcp-client-inspector', scopes: ['test:read'], status: 'active' },
    ];
    expect(await countExternalScopeGrantees(OWNER, CHANNEL, CONNECTOR_DID)).toBe(2);
  });
});

// ── connectorConsentRef ───────────────────────────────────────────────────────

describe('connectorConsentRef', () => {
  it('builds a stable ref', () => {
    expect(connectorConsentRef('asset_xyz', 'test:read')).toBe('asset_xyz:test:read');
  });

  it('embeds appDid into the ref when given (#1695)', () => {
    expect(connectorConsentRef('asset_xyz', 'test:read', 'did:imajin:client-a'))
      .toBe('asset_xyz#did:imajin:client-a:test:read');
  });

  it('produces a different ref per appDid for the same asset + scope', () => {
    const a = connectorConsentRef('asset_xyz', 'test:read', 'did:imajin:client-a');
    const b = connectorConsentRef('asset_xyz', 'test:read', 'did:imajin:client-b');
    expect(a).not.toBe(b);
  });
});

// ── syncConnectorConsentGrants ────────────────────────────────────────────────

describe('syncConnectorConsentGrants — grant', () => {
  const isOnConsent = (s: string) => s === 'test:write';

  it('inserts an active row for an on-consent scope', async () => {
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, ['test:write'], isOnConsent);
    const ins = h.insertCalls.find((c) => c.table === h.F.consentGrants);
    expect(ins?.values).toMatchObject({
      subject: OWNER, grantedTo: CONNECTOR_DID, purpose: 'document.projection',
      allowedFields: ['test:write'], status: 'active', consentRef: `${ASSET_ID}:test:write`,
    });
  });

  it('does not insert a row for a silent scope', async () => {
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, ['test:read'], isOnConsent);
    expect(h.insertCalls.filter((c) => c.table === h.F.consentGrants)).toHaveLength(0);
  });

  it('re-activates a revoked row instead of inserting a duplicate', async () => {
    h.state.consentRows = [{ ...consentRow('test:write'), status: 'revoked' }];
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, ['test:write'], isOnConsent);
    expect(h.insertCalls.filter((c) => c.table === h.F.consentGrants)).toHaveLength(0);
    expect(h.state.consentRows[0].status).toBe('active');
  });
});

describe('syncConnectorConsentGrants — revoke', () => {
  const isOnConsent = (s: string) => s === 'test:write';

  it('revokes active rows for scopes removed from the manifest', async () => {
    h.state.consentRows = [consentRow('test:write')];
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, [], isOnConsent);
    expect(h.state.consentRows[0].status).toBe('revoked');
  });

  it('preserves rows for scopes still in the manifest', async () => {
    h.state.consentRows = [consentRow('test:write')];
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, ['test:write'], isOnConsent);
    expect(h.state.consentRows[0].status).toBe('active');
  });

  it('is a no-op when there are no existing active rows', async () => {
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, [], isOnConsent);
    expect(h.updateCalls.filter((c) => c.table === h.F.consentGrants)).toHaveLength(0);
  });
});

// ── syncConnectorConsentGrants — per-client appDid (#1695) ────────────────────

describe('syncConnectorConsentGrants — per-client appDid (#1695)', () => {
  const isOnConsent = (s: string) => s === 'test:write';
  const CLIENT_DID = 'did:imajin:client-a';

  it('writes grantedTo = appDid instead of the connector DID', async () => {
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, ['test:write'], isOnConsent, CLIENT_DID);
    const ins = h.insertCalls.find((c) => c.table === h.F.consentGrants);
    expect(ins?.values).toMatchObject({ grantedTo: CLIENT_DID, consentRef: `${ASSET_ID}#${CLIENT_DID}:test:write` });
  });

  it('does not disturb an existing connector-wide row for the same scope', async () => {
    h.state.consentRows = [consentRow('test:write')]; // grantedTo: CONNECTOR_DID
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, ['test:write'], isOnConsent, CLIENT_DID);

    expect(h.state.consentRows).toHaveLength(2);
    const connectorWide = h.state.consentRows.find((r) => r.grantedTo === CONNECTOR_DID);
    expect(connectorWide).toMatchObject({ status: 'active' });
  });

  it('revoking the per-client scope leaves the connector-wide row active', async () => {
    h.state.consentRows = [consentRow('test:write')]; // grantedTo: CONNECTOR_DID, still active
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, ['test:write'], isOnConsent, CLIENT_DID);
    await syncConnectorConsentGrants(OWNER, CONNECTOR_DID, ASSET_ID, [], isOnConsent, CLIENT_DID);

    const perClient = h.state.consentRows.find((r) => r.grantedTo === CLIENT_DID);
    const connectorWide = h.state.consentRows.find((r) => r.grantedTo === CONNECTOR_DID);
    expect(perClient).toMatchObject({ status: 'revoked' });
    expect(connectorWide).toMatchObject({ status: 'active' });
  });
});

// ── publishConnectorScopeManifest ─────────────────────────────────────────────

const publishOpts = (overrides = {}) => ({
  ownerDid: OWNER, connectorDid: CONNECTOR_DID, channel: CHANNEL,
  filename: 'test-manifest.md', scopeDescriptors: DESCRIPTORS,
  scopes: ['test:read'] as string[],
  isOnConsent: (s: string) => s === 'test:write',
  ...overrides,
});

describe('publishConnectorScopeManifest — new asset', () => {
  beforeEach(() => {
    mockCreate.mockResolvedValue({ asset: assetRow(), deduplicated: false });
  });

  it('creates asset with correct shape', async () => {
    await publishConnectorScopeManifest(publishOpts());
    expect(mockCreate).toHaveBeenCalledOnce();
    const call = mockCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(call.ownerDid).toBe(OWNER);
    expect(call.filename).toBe('test-manifest.md');
    expect(call.mimeType).toBe('text/markdown');
    expect(call.dedup).toBe(false);
  });

  it('stamps metadata before updateAssetContent', async () => {
    await publishConnectorScopeManifest(publishOpts());
    const meta = h.updateCalls.find((c) => c.table === h.F.assets && typeof c.set.metadata === 'object');
    expect(meta?.set.metadata).toMatchObject({ kind: 'scope-manifest', connector: CONNECTOR_DID, channel: CHANNEL });
    expect(mockCreate.mock.invocationCallOrder[0]).toBeLessThan(mockUpdate.mock.invocationCallOrder[0]);
  });

  it('returns the asset id', async () => {
    expect(await publishConnectorScopeManifest(publishOpts())).toBe(ASSET_ID);
  });

  it('throws when updateAssetContent fails', async () => {
    mockUpdate.mockResolvedValue({ ok: false, code: 'forbidden', message: 'denied' });
    await expect(publishConnectorScopeManifest(publishOpts())).rejects.toThrow(/scope-manifest update failed/);
  });
});

describe('publishConnectorScopeManifest — existing asset', () => {
  beforeEach(() => { h.state.assetRows = [assetRow()]; });

  it.each([undefined, CONNECTOR_DID])('updates only connector authority for grantee %s', async appDid => {
    await publishConnectorScopeManifest(publishOpts({ appDid, slot: 'primary' }));
    expect(syncRegistryScopes).toHaveBeenCalledWith(OWNER, CHANNEL, ['test:read'], 'primary');
  });

  it('does not report scope withdrawal success when registry authority cannot be updated', async () => {
    syncRegistryScopes.mockRejectedValueOnce(new Error('registry unavailable'));
    await expect(publishConnectorScopeManifest(publishOpts({ scopes: [] }))).rejects.toThrow('registry unavailable');
  });

  it('skips createAsset when asset exists', async () => {
    await publishConnectorScopeManifest(publishOpts());
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('still calls updateAssetContent', async () => {
    await publishConnectorScopeManifest(publishOpts());
    expect(mockUpdate).toHaveBeenCalledOnce();
  });
});

// ── publishConnectorScopeManifest — per-client appDid (#1695) ─────────────────

describe('publishConnectorScopeManifest — per-client appDid (#1695)', () => {
  const CLIENT_DID = 'did:imajin:client-a';

  beforeEach(() => { h.state.assetRows = [assetRow()]; });

  it('writes the channel_links row with appDid = the client DID', async () => {
    await publishConnectorScopeManifest(publishOpts({ appDid: CLIENT_DID }));
    const row = h.state.channelRows.find((r) => r.appDid === CLIENT_DID);
    expect(row).toMatchObject({ scopes: ['test:read'], status: 'active' });
    expect(syncRegistryScopes).not.toHaveBeenCalled();
  });

  it('leaves a pre-existing connector-wide channel_links row untouched (additive, no backfill)', async () => {
    h.state.channelRows = [
      {
        id: 'clink_existing', channel: CHANNEL, channelUid: `${ASSET_ID}#test:read`,
        did: OWNER, appDid: CONNECTOR_DID, scopes: ['test:read'], status: 'active',
      },
    ];
    await publishConnectorScopeManifest(publishOpts({ appDid: CLIENT_DID }));

    const connectorWide = h.state.channelRows.find((r) => r.appDid === CONNECTOR_DID);
    const perClient = h.state.channelRows.find((r) => r.appDid === CLIENT_DID);
    expect(connectorWide).toMatchObject({ status: 'active' });
    expect(perClient).toMatchObject({ status: 'active' });
    expect(h.state.channelRows).toHaveLength(2);
  });

  it('gives the per-client row a distinct primary key from the connector-wide row', async () => {
    await publishConnectorScopeManifest(publishOpts()); // connector-wide (no appDid)
    await publishConnectorScopeManifest(publishOpts({ appDid: CLIENT_DID }));

    expect(h.state.channelRows).toHaveLength(2);
    const ids = h.state.channelRows.map((r) => r.id);
    expect(new Set(ids).size).toBe(2);
  });

  it('revoking scopes for one client does not revoke another client\'s row', async () => {
    await publishConnectorScopeManifest(publishOpts()); // connector-wide
    await publishConnectorScopeManifest(publishOpts({ appDid: CLIENT_DID }));

    await publishConnectorScopeManifest(publishOpts({ appDid: CLIENT_DID, scopes: [] }));

    const connectorWide = h.state.channelRows.find((r) => r.appDid === CONNECTOR_DID);
    const perClient = h.state.channelRows.find((r) => r.appDid === CLIENT_DID);
    expect(connectorWide).toMatchObject({ status: 'active' });
    expect(perClient).toMatchObject({ status: 'revoked' });
  });
});
