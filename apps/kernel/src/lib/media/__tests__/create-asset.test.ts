import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { nanoid } from 'nanoid';
import { applyGrants } from '../apply-grants';

vi.mock('../apply-grants', () => ({ applyGrants: vi.fn() }));

// ─── Mocks ─────────────────────────────────────────────────────────────────
//
// createAsset is the shared create pipeline (#1170). These tests specifically
// cover the article frontmatter projection step added in #1244: for markdown
// uploads, deriveArticleProjection must be called and its result reflected in
// the returned asset's metadata.

const mockInsertValuesReturning = vi.fn();
const mockInsertValues = vi.fn(() => ({
  returning: mockInsertValuesReturning,
  onConflictDoNothing: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([]) })),
}));
const legalMocks = vi.hoisted(() => ({ sign: vi.fn(), prepare: vi.fn() }));
vi.mock('@/src/lib/media/content-signer', () => ({ contentSigner: { sign: legalMocks.sign } }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: legalMocks.prepare }));
import { composeLegalEntity } from '../../profile/legal-entity-document';
import { legalEntityFixture } from '../../profile/__tests__/legal-entity-fixture';
const mockSelectFromWhereLimit = vi.fn().mockResolvedValue([]);
const mockSelectFromWhere = vi.fn(() => ({ limit: mockSelectFromWhereLimit }));
const mockSelectFrom = vi.fn(() => ({ where: mockSelectFromWhere }));
const mockUpdateSetWhere = vi.fn().mockResolvedValue(undefined);
const mockUpdateSet = vi.fn(() => ({ where: mockUpdateSetWhere }));

vi.mock('@/src/db', () => ({
  db: {
    transaction: vi.fn(async fn => fn({
      insert: () => ({ values: mockInsertValues }),
    })),
    select: vi.fn(() => ({ from: mockSelectFrom })),
    insert: vi.fn(() => ({ values: mockInsertValues })),
    update: vi.fn(() => ({ set: mockUpdateSet })),
  },
  assets: {},
  attestations: {},
  folders: {},
  assetFolders: {},
}));

vi.mock('node:crypto', () => ({
  createHash: vi.fn(() => ({
    update: vi.fn().mockReturnThis(),
    digest: vi.fn(() => 'deadbeef'),
  })),
}));

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('nanoid', () => ({ nanoid: vi.fn(() => 'testid1234567890') }));

vi.mock('drizzle-orm', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  sql: vi.fn(),
}));

const mockEmitAttestation = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock('@imajin/auth', () => ({
  hexToBytes: vi.fn(() => new Uint8Array()),
  emitAttestation: mockEmitAttestation,
}));

vi.mock('@/src/lib/media/classify', () => ({
  classifyAsset: vi.fn().mockResolvedValue({ category: 'text', confidence: 0.9 }),
}));

vi.mock('@imajin/logger', () => ({
  createLogger: vi.fn(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() })),
}));

vi.mock('@imajin/fair', async importOriginal => ({
  ...await importOriginal<typeof import('@imajin/fair')>(),
  getDefaultManifest: vi.fn(() => ({ id: '', created: '', access: {} })),
  signManifest: vi.fn(async (m: unknown) => m),
  canonicalize: vi.fn(() => '{}'),
}));

vi.mock('@imajin/dfos', () => ({
  publishContentEvent: vi.fn().mockResolvedValue(null),
}));

vi.mock('@imajin/cid', () => ({
  computeCid: vi.fn().mockResolvedValue('bafytest'),
}));

vi.mock('@/src/lib/media/blob-store-lore', () => ({
  blobStore: { put: vi.fn().mockResolvedValue(null) },
}));

const mockDeriveArticleProjection = vi.hoisted(() => vi.fn());
vi.mock('@/src/lib/media/folders', () => ({
  getOrCreateSystemFolder: vi.fn().mockResolvedValue('folder_test'),
  addAssetToGrantsFolder: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/src/lib/media/article-core', () => ({
  deriveArticleProjection: mockDeriveArticleProjection,
  // Real-implementation stand-in: mergeArticleMetadata is a pure merge helper.
  mergeArticleMetadata: (existing: unknown, article: unknown) => ({
    ...(typeof existing === 'object' && existing !== null ? (existing as Record<string, unknown>) : {}),
    article,
  }),
}));

import { createAsset, inferMime, isAllowedMime } from '../create-asset';

// ─── Helpers ───────────────────────────────────────────────────────────────

const MD_BUFFER = Buffer.from(
  '---\nslug: "hello"\ntitle: "Hello"\nstatus: "DRAFT"\ndate: "2026-07-07"\n---\n\n# Hello\n',
  'utf8',
);

const MARKDOWN_INPUT = {
  ownerDid: 'did:imajin:owner',
  buffer: MD_BUFFER,
  filename: 'hello.md',
  mimeType: 'text/markdown',
  context: { app: 'article' },
  classify: false,
};

function setupInsert(metadataOverride: unknown = { context: { app: 'article' } }) {
  const record = {
    id: 'asset_testid1234567890',
    ownerDid: 'did:imajin:owner',
    filename: 'hello.md',
    mimeType: 'text/markdown',
    size: MD_BUFFER.byteLength,
    storagePath: '/mnt/media/did_imajin_owner/assets/asset_testid1234567890.md',
    hash: 'deadbeef',
    cid: 'bafytest',
    fairManifest: {},
    fairPath: '/mnt/media/did_imajin_owner/assets/asset_testid1234567890.fair.json',
    metadata: metadataOverride,
    createdAt: new Date(),
  };
  mockInsertValuesReturning.mockResolvedValueOnce([record]);
  return record;
}

beforeEach(() => {
  vi.clearAllMocks();
  legalMocks.sign.mockImplementation(async manifest => ({ ...manifest, signature: { value: 'fixture-signature' } }));
  legalMocks.prepare.mockResolvedValue({ id: 'att_legal', signature: 'fixture-signature' });
  vi.stubEnv('PLATFORM_DID', 'did:imajin:node');
  mockEmitAttestation.mockReset().mockResolvedValue({});
  vi.mocked(writeFile).mockReset().mockResolvedValue(undefined);
  // Restore chained implementations cleared by clearAllMocks.
  mockSelectFromWhere.mockImplementation(() => ({ limit: mockSelectFromWhereLimit }));
  mockSelectFrom.mockImplementation(() => ({ where: mockSelectFromWhere }));
  mockInsertValues.mockImplementation(() => ({
    returning: mockInsertValuesReturning,
    onConflictDoNothing: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([]) })),
  }));
  mockUpdateSet.mockImplementation(() => ({ where: mockUpdateSetWhere }));
  mockSelectFromWhereLimit.mockResolvedValue([]); // default: no dedup match
  mockUpdateSetWhere.mockResolvedValue(undefined);
});

describe('createAsset — signed legal control document', () => {
  it('applies uploaded recipients through the grant service, starting private even in a public context', async () => {
    const record = setupInsert();
    mockDeriveArticleProjection.mockResolvedValue({ article: null });
    const recipients = { invited: [{ email: 'person@example.org', delivery: 'email', emailSent: false, url: '/invite', code: 'code' }], granted: [], revoked: [] };
    vi.mocked(applyGrants).mockResolvedValueOnce({ ok: true, asset: record, recipients } as never);
    const authorize = vi.fn().mockResolvedValue(undefined);
    const saved = await createAsset({
      ...MARKDOWN_INPUT, buffer: Buffer.from('---\ntitle: Letter\nrecipients: ["person@example.org"]\n---\nSecret'),
      context: { app: 'profile' }, authorizeRecipients: authorize,
    });
    expect(authorize).toHaveBeenCalledOnce();
    expect(applyGrants).toHaveBeenCalledWith(record.id, record.ownerDid, [{ email: 'person@example.org' }], [], expect.any(String), false, { onOutcome: expect.any(Function) });
    expect(saved.recipients).toEqual(recipients);
    expect(mockInsertValues.mock.calls[0][0].fairManifest.access).toEqual({ type: 'private' });
  });
  it('rejects unauthorized recipients before file or database writes', async () => {
    await expect(createAsset({
      ...MARKDOWN_INPUT, buffer: Buffer.from('---\nrecipients: ["person@example.org"]\n---\nSecret'),
      authorizeRecipients: async () => { throw new Error('Missing media:share'); },
    })).rejects.toThrow('Sharing permission');
    expect(writeFile).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });
  it('rejects malformed recipient headers before storage', async () => {
    await expect(createAsset({
      ...MARKDOWN_INPUT, buffer: Buffer.from('---\nrecipients: nope\n---\nSecret'),
    })).rejects.toThrow('recipients');
    expect(writeFile).not.toHaveBeenCalled();
  });
  it('binds staged immutable brief bytes into the signed manifest before storing them', async () => {
    const tx = { insert: () => ({ values: mockInsertValues }) };
    setupInsert();
    await createAsset({
      ownerDid: MARKDOWN_INPUT.ownerDid, buffer: MD_BUFFER, filename: 'warp-brief.txt', mimeType: 'text/plain',
      access: 'private', dedup: false, classify: false, immutable: true, status: 'processing', tx,
    } as Parameters<typeof createAsset>[0]);
    expect(legalMocks.sign).toHaveBeenCalledWith(expect.objectContaining({
      access: { type: 'private' }, integrity: { hash: 'deadbeef', size: MD_BUFFER.byteLength },
    }));
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({
      ownerDid: MARKDOWN_INPUT.ownerDid, immutable: true, status: 'processing',
      fairManifest: expect.objectContaining({ signature: { value: 'fixture-signature' } }),
    }));
    expect(mockEmitAttestation).not.toHaveBeenCalled();
  });
  it('preserves the deleted record mirror when the legal entity is recreated', async () => {
    setupInsert({ kind: 'legal-entity' });
    await createAsset(legalInput());
    const firstValues = mockInsertValues.mock.calls[0][0];
    // Revoke retains this row and its signed mirror; create must use a new ID.
    firstValues.status = 'deleted';
    vi.mocked(nanoid).mockReturnValueOnce('recreated1234567');
    setupInsert({ kind: 'legal-entity' });
    await createAsset(legalInput());
    const records = mockInsertValues.mock.calls.map(([values]) => values).filter(values => values.fairPath);
    expect(records[1].fairPath).not.toBe(records[0].fairPath);
    expect(records[0].status).toBe('deleted');
    expect(records[1].fairPath).toMatch(/asset_recreated1234567\.fair\.json$/);
    expect(writeFile).toHaveBeenCalledWith(records[0].fairPath, expect.any(String));
    expect(writeFile).toHaveBeenCalledWith(records[1].fairPath, expect.any(String));
    expect(vi.mocked(writeFile).mock.calls.filter(([path]) => path === records[0].fairPath)).toHaveLength(1);
  });
  function legalInput() {
    return {
      ...MARKDOWN_INPUT, controlDocument: 'legal-entity' as const,
      buffer: Buffer.from(composeLegalEntity(MARKDOWN_INPUT.ownerDid, legalEntityFixture())),
      context: null, filename: 'legal-entity.md',
    };
  }
  it('writes the conventional private signed doc, immutable to generic tools, with no field copies', async () => {
    setupInsert({ kind: 'legal-entity' });
    await createAsset(legalInput());
    expect(writeFile).toHaveBeenCalledWith(expect.stringMatching(/\/assets\/legal-entity\.md$/), expect.any(Buffer));
    expect(writeFile).toHaveBeenCalledWith(expect.stringMatching(/\/assets\/asset_testid1234567890\.fair\.json$/), expect.stringContaining('fixture-signature'));
    expect(legalMocks.sign).toHaveBeenCalledWith(expect.objectContaining({
      access: { type: 'private' }, integrity: { hash: 'deadbeef', size: legalInput().buffer.byteLength },
    }));
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { kind: 'legal-entity' }, immutable: true,
    }));
    expect(legalMocks.prepare).toHaveBeenCalledWith(expect.objectContaining({
      type: 'document.created', subjectDid: MARKDOWN_INPUT.ownerDid,
      payload: expect.objectContaining({ schema: 'legal-entity:v1', operation: 'save' }),
    }));
    expect(mockDeriveArticleProjection).not.toHaveBeenCalled();
  });
  it('does not write any bytes when signing or attestation preparation fails', async () => {
    legalMocks.sign.mockRejectedValueOnce(new Error('unavailable'));
    await expect(createAsset(legalInput())).rejects.toThrow('unavailable');
    legalMocks.prepare.mockRejectedValueOnce(new Error('attestation unavailable'));
    await expect(createAsset(legalInput())).rejects.toThrow('attestation unavailable');
    expect(writeFile).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });
  it('rejects invalid legal schema before file/DB writes', async () => {
    await expect(createAsset({ ...legalInput(), buffer: Buffer.from('no header') })).rejects.toThrow('kind');
    expect(writeFile).not.toHaveBeenCalled();
  });
});

afterEach(() => vi.unstubAllEnvs());

describe('createAsset — JSON MIME allowlist (#2889)', () => {
  const staged = {
    ...MARKDOWN_INPUT, context: null, dedup: false, classify: false,
    immutable: true, status: 'processing' as const, access: 'private',
  };
  it('stages a signed immutable row on its caller transaction without upload side effects', async () => {
    setupInsert();
    const tx = { insert: vi.fn(() => ({ values: mockInsertValues })) };
    await createAsset({ ...staged, tx: tx as never });
    expect(tx.insert).toHaveBeenCalledOnce();
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ status: 'processing', immutable: true }));
    expect(legalMocks.sign).toHaveBeenCalledOnce();
    expect(mockEmitAttestation).not.toHaveBeenCalled();
    expect(mockDeriveArticleProjection).not.toHaveBeenCalled();
  });
  it.each([
    { tx: undefined }, { immutable: false }, { access: 'public' },
    { dedup: true }, { classify: true }, { context: { app: 'profile' } }, { controlDocument: 'legal-entity' as const },
  ])('refuses an unsafe staged configuration before storage', async override => {
    const tx = { insert: vi.fn() };
    await expect(createAsset({ ...staged, tx: tx as never, ...override })).rejects.toThrow('Staged assets require');
    expect(writeFile).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });
  it('fails closed if staged signing fails, before any file or row write', async () => {
    legalMocks.sign.mockRejectedValueOnce(new Error('Synthetic signing failure'));
    await expect(createAsset({ ...staged, tx: {} as never })).rejects.toThrow('Synthetic signing failure');
    expect(writeFile).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });
  it('allows application/json as an exact MIME type', () => {
    expect(isAllowedMime('application/json')).toBe(true);
    expect(isAllowedMime('application/pdf')).toBe(true);
  });

  it.each(['application/x-msdownload', 'application/json-patch+json', 'application/octet-stream'])(
    'does not widen the allowlist to %s',
    (mimeType) => {
      expect(isAllowedMime(mimeType)).toBe(false);
    },
  );

  it.each(['application/json', 'application/octet-stream'])(
    'creates a JSON asset after resolving %s',
    async (browserMime) => {
      const input = {
        ownerDid: MARKDOWN_INPUT.ownerDid,
        buffer: Buffer.from('{"survey":"legacy"}'),
        filename: 'survey.json',
        mimeType: inferMime(browserMime, 'survey.json'),
        classify: false,
      };
      const record = { id: 'asset_json', ...input, metadata: {} };
      mockInsertValuesReturning.mockResolvedValueOnce([record]);

      const result = await createAsset(input);

      expect(result).toEqual({ asset: record, deduplicated: false });
      expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({
        filename: 'survey.json',
        mimeType: 'application/json',
      }));
      expect(writeFile).toHaveBeenCalledWith(expect.stringMatching(/\/assets\/[^/]+\.json$/), input.buffer);
    },
  );

  it('rejects an executable MIME before storage or database writes', async () => {
    await expect(createAsset({
      ...MARKDOWN_INPUT,
      filename: 'survey.json',
      mimeType: 'application/x-msdownload',
    })).rejects.toThrow('MIME type application/x-msdownload is not allowed');

    expect(writeFile).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });
});

describe('createAsset — media.uploaded (#2276)', () => {
  const input = { ...MARKDOWN_INPUT, mimeType: 'text/plain', baseUrl: 'https://test.imajin.ai' };

  it('emits node-witnessed provenance only after the .fair and asset row are written', async () => {
    setupInsert();

    await createAsset(input);
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(String(vi.mocked(writeFile).mock.calls[1][0])).toMatch(/\.fair\.json$/);
    expect(vi.mocked(writeFile).mock.invocationCallOrder[1]).toBeLessThan(mockEmitAttestation.mock.invocationCallOrder[0]);
    expect(mockInsertValuesReturning.mock.invocationCallOrder[0]).toBeLessThan(mockEmitAttestation.mock.invocationCallOrder[0]);

    expect(mockEmitAttestation).toHaveBeenCalledTimes(1);
    expect(mockEmitAttestation).toHaveBeenCalledWith({
      issuer_did: 'did:imajin:node',
      subject_did: 'did:imajin:asset_testid1234567890',
      type: 'media.uploaded',
      context_id: 'asset_testid1234567890',
      context_type: 'media',
      payload: {
        disclosure_scope: 'public',
        asset_did: 'did:imajin:asset_testid1234567890',
        uploader_did: input.ownerDid,
        owner_did: input.ownerDid,
        fair_manifest_ref: 'https://test.imajin.ai/media/api/assets/asset_testid1234567890/fair',
        fair_manifest_digest: 'sha256:deadbeef',
        content_hash: 'deadbeef',
      },
    });
  });

  it('preserves the agent uploader separately from the acting principal owner', async () => {
    setupInsert();
    await createAsset({ ...input, uploadedBy: 'did:imajin:agent' });
    expect(mockEmitAttestation).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({
        uploader_did: 'did:imajin:agent',
        owner_did: input.ownerDid,
      }),
    }));
  });

  it.each([1, 2])('does not emit when storage write %i fails', async (writeNumber) => {
    if (writeNumber === 2) vi.mocked(writeFile).mockResolvedValueOnce(undefined);
    vi.mocked(writeFile).mockRejectedValueOnce(new Error('disk full'));
    await expect(createAsset(input)).rejects.toThrow('Storage failure');
    expect(mockEmitAttestation).not.toHaveBeenCalled();
  });

  it('does not emit when the asset row insert fails', async () => {
    mockInsertValuesReturning.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(createAsset(input)).rejects.toThrow('Database failure');
    expect(mockEmitAttestation).not.toHaveBeenCalled();
  });

  it('does not mint new provenance for a dedup hit owned by someone else', async () => {
    mockSelectFromWhereLimit.mockResolvedValueOnce([{ id: 'asset_existing', ownerDid: 'did:imajin:other' }]);
    expect((await createAsset(input)).deduplicated).toBe(true);
    expect(writeFile).not.toHaveBeenCalled();
    expect(mockEmitAttestation).not.toHaveBeenCalled();
  });

  it.each(['throw', 'reject', 'pending'])('completes successfully when the emitter is %s', async (behavior) => {
    setupInsert();
    mockEmitAttestation.mockImplementation(() => {
      if (behavior === 'throw') throw new Error('emitter threw');
      if (behavior === 'reject') return Promise.reject(new Error('delivery failed'));
      return new Promise(() => { /* Simulate delivery that never completes. */ });
    });
    const result = await createAsset(input);
    expect(result.asset.id).toBe('asset_testid1234567890');
    expect(mockEmitAttestation).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('skips rather than fabricating an issuer when the node DID is unavailable', async () => {
    setupInsert();
    vi.stubEnv('PLATFORM_DID', '');
    expect((await createAsset(input)).deduplicated).toBe(false);
    expect(mockEmitAttestation).not.toHaveBeenCalled();
  });
});
// ─── Tests ─────────────────────────────────────────────────────────────────

describe('createAsset — article frontmatter projection (#1244)', () => {
  it('calls deriveArticleProjection for a markdown upload', async () => {
    setupInsert();
    mockDeriveArticleProjection.mockResolvedValueOnce({ article: null });

    await createAsset(MARKDOWN_INPUT);

    expect(mockDeriveArticleProjection).toHaveBeenCalledTimes(1);
    const [calledAssetId, calledContent] = mockDeriveArticleProjection.mock.calls[0] as [string, string];
    expect(calledAssetId).toBe('asset_testid1234567890');
    expect(calledContent).toContain('slug: "hello"');
  });

  it('reflects metadata.article in the returned asset when frontmatter is valid', async () => {
    setupInsert();
    const article = { slug: 'hello', title: 'Hello', status: 'DRAFT', date: '2026-07-07' };
    mockDeriveArticleProjection.mockResolvedValueOnce({ article });

    const { asset, deduplicated } = await createAsset(MARKDOWN_INPUT);

    expect(deduplicated).toBe(false);
    const meta = asset.metadata as Record<string, unknown>;
    expect(meta.article).toEqual(article);
  });

  it('leaves metadata unchanged when markdown has no valid article frontmatter (plain note)', async () => {
    setupInsert({ context: { app: 'article' } });
    mockDeriveArticleProjection.mockResolvedValueOnce({ article: null });

    const { asset } = await createAsset(MARKDOWN_INPUT);

    const meta = asset.metadata as Record<string, unknown>;
    expect(meta.article).toBeUndefined();
  });

  it('does NOT call deriveArticleProjection for non-markdown uploads', async () => {
    mockInsertValuesReturning.mockResolvedValueOnce([{
      id: 'asset_testid1234567890',
      ownerDid: 'did:imajin:owner',
      filename: 'photo.png',
      mimeType: 'image/png',
      size: 6,
      storagePath: '/mnt/media/did_imajin_owner/assets/asset_testid1234567890.png',
      hash: 'deadbeef',
      cid: 'bafytest',
      fairManifest: {},
      fairPath: null,
      metadata: {},
      createdAt: new Date(),
    }]);

    await createAsset({
      ownerDid: 'did:imajin:owner',
      buffer: Buffer.from('binary'),
      filename: 'photo.png',
      mimeType: 'image/png',
      classify: false,
    });

    expect(mockDeriveArticleProjection).not.toHaveBeenCalled();
  });

  it.each([
    ['photo.png', '.png'],
    ['x.a\\..\\b', ''],
    ['../../evil.png', '.png'],
    ['x.' + 'a'.repeat(40), ''],
  ])('derives a safe on-disk extension from the upload name %j (#2681)', async (filename, ext) => {
    setupInsert();
    vi.mocked(writeFile).mockClear();

    await createAsset({ ...MARKDOWN_INPUT, filename, mimeType: 'image/png', classify: false });

    const storagePath = String(vi.mocked(writeFile).mock.calls[0][0]);
    expect(storagePath).toBe(`/mnt/media/did_imajin_owner/assets/asset_testid1234567890${ext}`);
  });

  it('is non-fatal: returns the asset even when deriveArticleProjection throws', async () => {
    setupInsert();
    mockDeriveArticleProjection.mockRejectedValueOnce(new Error('DB timeout'));

    const { asset } = await createAsset(MARKDOWN_INPUT);

    expect(asset.id).toBe('asset_testid1234567890');
    const meta = asset.metadata as Record<string, unknown>;
    expect(meta.article).toBeUndefined();
  });

  it('skips projection for a dedup match and returns the existing asset unchanged', async () => {
    const existing = {
      id: 'asset_existing',
      ownerDid: 'did:imajin:owner',
      filename: 'hello.md',
      mimeType: 'text/markdown',
      metadata: { article: { slug: 'old' }, context: { app: 'article' } },
      cid: 'bafytest',
      status: 'active',
    };
    // CID dedup match on first select call.
    mockSelectFromWhereLimit.mockResolvedValueOnce([existing]);

    const { asset, deduplicated } = await createAsset(MARKDOWN_INPUT);

    expect(deduplicated).toBe(true);
    expect(asset.id).toBe('asset_existing');
    expect(mockDeriveArticleProjection).not.toHaveBeenCalled();
  });
});
