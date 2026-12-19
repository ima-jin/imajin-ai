import { describe, it, expect, vi } from 'vitest';

// ─── MCP scope-manifest wrapper tests ────────────────────────────────────────
//
// Tests the MCP-specific layer: descriptor values, constants, and that the
// wrapper functions delegate to scope-manifest-core with the right parameters.
// The core logic (DB queries, consent grant sync, publish orchestration) is
// tested in kernel/__tests__/scope-manifest-core.test.ts.

const { mockBuild, mockFind, mockReadActive, mockSync, mockPublish } = vi.hoisted(() => ({
  mockBuild: vi.fn(() => 'yaml-content'),
  mockFind: vi.fn(async () => null),
  mockReadActive: vi.fn(async (): Promise<string[]> => []),
  mockSync: vi.fn(async () => undefined),
  mockPublish: vi.fn(async () => 'asset_xxx'),
}));

vi.mock('@/src/lib/kernel/scope-manifest-core', () => ({
  buildConnectorManifestContent: mockBuild,
  findConnectorManifestAsset: mockFind,
  readActiveConnectorScopes: mockReadActive,
  syncConnectorConsentGrants: mockSync,
  publishConnectorScopeManifest: mockPublish,
}));

vi.mock('../oauth-config', () => ({
  MCP_CONNECTOR_DID: 'did:imajin:mcp-connector',
  MCP_CHANNEL: 'mcp',
}));

// widenMcpClientScopes (#1647) pulls the real DB handle into this module, and
// `createDb` throws without DATABASE_URL. Stub it out — the widen path has its
// own suite (scope-manifest-widen.test.ts).
vi.mock('@/src/db', () => ({
  db: {},
  oauthRefreshTokens: {},
  registryApps: {},
}));

import {
  buildManifestContent,
  findMcpManifestAsset,
  readActiveMcpScopes,
  syncConsentGrants,
  publishMcpScopeManifest,
  VALID_MCP_SCOPES,
  MCP_SCOPE_DESCRIPTORS,
} from '../scope-manifest';

const MCP_DID = 'did:imajin:mcp-connector';

// ── Descriptor / constant tests ───────────────────────────────────────────────

describe('MCP_SCOPE_DESCRIPTORS', () => {
  it('defines all thirteen MCP scopes', () => {
    expect(new Set(VALID_MCP_SCOPES)).toEqual(
      new Set([
        'media:read', 'media:write', 'media:share', 'connections:read',
        'messages:read', 'messages:write',
        // #1679 — re-homed from the Warp connector, which could not publish it
        // without a sealed Agent key.
        'discovery:read',
        'intent-capture:read', 'intent-capture:write',
        // #1730 — corpus proxy tools (kernel auth-gates, apps/corpus indexes/searches).
        'corpus:read', 'corpus:write',
        // #2297 — loops_list/loops_get, thin per-principal readers over the
        // kernel.loops registry projection (#2295).
        'loops:read',
        // #2316 — cycle_run/cycle_status, the one-statement sprint-cycle trigger
        // over the 'cycle' loopKind (#2314).
        'cycle:run',
      ]),
    );
  });

  /**
   * #1679: `silent` and credential-free, so publishing this manifest is the whole
   * grant — no consent row, no key, no second step. If it ever derives a consent
   * barrier here the move has bought nothing.
   */
  it('discovery:read is silent with no viewer (credential-free read)', () => {
    const r = MCP_SCOPE_DESCRIPTORS['discovery:read'].release;
    expect(r.discloses_others).toBe(false);
    expect(r.sensitive).toBe(false);
    expect(r.release).toBeUndefined();
    expect(r.viewer).toBeUndefined();
  });

  it.each(['media:read', 'connections:read', 'messages:read', 'intent-capture:read', 'corpus:read', 'loops:read'] as const)(
    '%s is silent (no release override, discloses_others: false)',
    (scope) => {
      const r = MCP_SCOPE_DESCRIPTORS[scope].release;
      expect(r.discloses_others).toBe(false);
      expect(r.sensitive).toBe(false);
      expect(r.release).toBeUndefined();
    },
  );

  it.each(['media:write', 'messages:write', 'corpus:write'] as const)(
    '%s is on-consent (explicit release override)',
    (scope) => {
      const r = MCP_SCOPE_DESCRIPTORS[scope].release;
      expect(r.release).toBe('on-consent');
      expect(r.viewer).toBe(MCP_DID);
    },
  );

  it('media:share is on-consent (derived from discloses_others: true)', () => {
    const r = MCP_SCOPE_DESCRIPTORS['media:share'].release;
    expect(r.discloses_others).toBe(true);
    expect(r.sensitive).toBe(false);
    expect(r.viewer).toBe(MCP_DID);
    // No explicit release override — tier is derived from 2×2
    expect(r.release).toBeUndefined();
  });

  // #1298 — the inference surface stopped riding the media scopes.
  it('intent-capture:write is owner-only (derived from sensitive: true, signs attestations)', () => {
    const r = MCP_SCOPE_DESCRIPTORS['intent-capture:write'].release;
    expect(r.discloses_others).toBe(false);
    expect(r.sensitive).toBe(true);
    // No explicit override — the 2×2 derives owner-only on its own.
    expect(r.release).toBeUndefined();
    expect(r.viewer).toBe(MCP_DID);
  });

  // #2316 — starting a cycle stands up a whole automation loop tied to the
  // caller's own authority, even though today's phase runner is a stub.
  it('cycle:run is owner-only (derived from sensitive: true, same quadrant as intent-capture:write)', () => {
    const r = MCP_SCOPE_DESCRIPTORS['cycle:run'].release;
    expect(r.discloses_others).toBe(false);
    expect(r.sensitive).toBe(true);
    expect(r.release).toBeUndefined();
    expect(r.viewer).toBe(MCP_DID);
  });

  // #1730 — corpus proxy tools (silent/on-consent already covered by the
  // parameterized groups above).
});

// ── Delegation tests ──────────────────────────────────────────────────────────

describe('buildManifestContent', () => {
  it('writes canonical descriptors for legacy capture input', () => {
    buildManifestContent(['inference:read']);
    expect(mockBuild).toHaveBeenLastCalledWith(MCP_DID, 'mcp', MCP_SCOPE_DESCRIPTORS, ['intent-capture:read']);
  });
  it('calls buildConnectorManifestContent with MCP DID, channel, descriptors', () => {
    buildManifestContent(['media:read']);
    expect(mockBuild).toHaveBeenCalledWith(
      MCP_DID, 'mcp', MCP_SCOPE_DESCRIPTORS, ['media:read'],
    );
  });
});

describe('findMcpManifestAsset', () => {
  it('calls findConnectorManifestAsset with ownerDid and MCP DID', async () => {
    await findMcpManifestAsset('did:owner');
    expect(mockFind).toHaveBeenCalledWith('did:owner', MCP_DID);
  });
});

describe('readActiveMcpScopes', () => {
  it('shows old stored grants as canonical toggles without altering stored scopes', async () => {
    const stored = ['inference:read', 'intent-capture:read', 'inference:write'];
    mockReadActive.mockResolvedValueOnce(stored);
    expect(await readActiveMcpScopes('did:owner')).toEqual(['intent-capture:read', 'intent-capture:write']);
    expect(stored).toEqual(['inference:read', 'intent-capture:read', 'inference:write']);
  });
  it('calls readActiveConnectorScopes with mcp channel and MCP DID', async () => {
    await readActiveMcpScopes('did:owner');
    expect(mockReadActive).toHaveBeenCalledWith('did:owner', 'mcp', MCP_DID);
  });
});

describe('syncConsentGrants', () => {
  it('passes on-consent predicate to syncConnectorConsentGrants', async () => {
    await syncConsentGrants('did:owner', 'asset_x', ['media:write', 'media:share']);
    expect(mockSync).toHaveBeenCalledOnce();
    const [, connDid, , , isOnConsent] = mockSync.mock.calls[0];
    expect(connDid).toBe(MCP_DID);
    // on-consent scopes
    expect(isOnConsent('media:write')).toBe(true);
    expect(isOnConsent('media:share')).toBe(true);
    // owner-only scopes still record a consent row (#1298)
    expect(isOnConsent('intent-capture:write')).toBe(true);
    // silent scopes
    expect(isOnConsent('media:read')).toBe(false);
    expect(isOnConsent('connections:read')).toBe(false);
    expect(isOnConsent('intent-capture:read')).toBe(false);
    expect(isOnConsent('discovery:read')).toBe(false);
    // unknown scope → never tier
    expect(isOnConsent('unknown:scope')).toBe(false);
  });
});

describe('publishMcpScopeManifest', () => {
  it('publishes legacy capture requests through the canonical signed lifecycle', async () => {
    await publishMcpScopeManifest('did:org', ['inference:write'], 'did:client');
    expect(mockPublish).toHaveBeenLastCalledWith(expect.objectContaining({
      ownerDid: 'did:org', appDid: 'did:client', scopes: ['intent-capture:write'],
    }));
    mockPublish.mockClear();
  });
  it('calls publishConnectorScopeManifest with correct MCP opts', async () => {
    await publishMcpScopeManifest('did:owner', ['media:read', 'connections:read']);
    expect(mockPublish).toHaveBeenCalledOnce();
    const opts = mockPublish.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.connectorDid).toBe(MCP_DID);
    expect(opts.channel).toBe('mcp');
    expect(opts.filename).toBe('mcp-scope-manifest.md');
    expect(opts.scopeDescriptors).toBe(MCP_SCOPE_DESCRIPTORS);
    expect(opts.scopes).toEqual(['media:read', 'connections:read']);
  });

  it('isOnConsent predicate correctly classifies scopes', async () => {
    await publishMcpScopeManifest('did:owner', ['media:write']);
    const opts = mockPublish.mock.calls[0][0] as Record<string, unknown>;
    const isOnConsent = opts.isOnConsent as (s: string) => boolean;
    expect(isOnConsent('media:write')).toBe(true);
    expect(isOnConsent('media:share')).toBe(true);
    expect(isOnConsent('media:read')).toBe(false);
    expect(isOnConsent('connections:read')).toBe(false);
  });
});
