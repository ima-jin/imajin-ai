import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mocks ─────────────────────────────────────────────────────────────────
//
// POST /media/api/assets owns the upload half of the #1542 article-frontmatter
// guard: article-context markdown with no usable `---` header must come back
// with a warning + `articleProjection: null` (or a 400 under `strict`), while
// plain-note uploads stay completely untouched. Everything downstream of the
// guard (createAsset) is stubbed — this is about the response contract.

const mockCreateAsset = vi.hoisted(() => vi.fn());
const mockIdentityLimit = vi.hoisted(() => vi.fn().mockResolvedValue([{ tier: 'soft', uploadLimitMb: 50 }]));

vi.mock('@/src/db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: mockIdentityLimit })) })),
    })),
  },
  assets: {},
  identities: { id: 'id', tier: 'tier', uploadLimitMb: 'uploadLimitMb' },
}));

vi.mock('drizzle-orm', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  sql: vi.fn(),
  ilike: vi.fn(),
  like: vi.fn(),
}));

import { createAuthMock, createNodeUrlMock, createLoggerMock, appToken, APP_TOKEN_WRITE_ONLY, APP_TOKEN_NO_SCOPES } from './media-auth-test-helpers';

const mockVerifyAppToken = vi.hoisted(() => vi.fn(async () => null));

vi.mock('@imajin/auth', () => createAuthMock(mockVerifyAppToken));
vi.mock('@/src/lib/http/node-url', () => createNodeUrlMock());
vi.mock('@imajin/logger', () => createLoggerMock());

vi.mock('@imajin/config', () => ({
  rateLimit: vi.fn(() => ({ limited: false })),
  getClientIP: vi.fn(() => '127.0.0.1'),
}));

vi.mock('@/src/lib/kernel/cors', () => ({
  corsHeaders: vi.fn(() => ({})),
  corsOptions: vi.fn(() => new Response(null, { status: 204 })),
}));

vi.mock('@/src/lib/media/create-asset', async (importOriginal) => ({
  ...await importOriginal<typeof import('../create-asset')>(),
  createAsset: mockCreateAsset,
}));

import type { NextRequest } from 'next/server';
import { requireAuth } from '@imajin/auth';
import { POST } from '@/app/media/api/assets/route';
import { RecipientPermissionError } from '../grant-recipients';

// ─── Helpers ───────────────────────────────────────────────────────────────

const HEADERLESS = '# Newsletter\n\nNo YAML header here.\n';
const WITH_HEADER =
  '---\nslug: "hello"\ntitle: "Hello"\nstatus: "DRAFT"\ndate: "2026-08-01"\n---\n\n# Hello\n';

interface UploadOptions {
  content?: string;
  filename?: string;
  type?: string;
  context?: Record<string, unknown>;
  strict?: string;
}

function uploadRequest({
  content = HEADERLESS,
  filename = 'newsletter.md',
  type = 'text/markdown',
  context,
  strict,
  compact,
  bearer,
}: UploadOptions & { compact?: boolean; bearer?: string } = {}): NextRequest {
  const form = new FormData();
  form.append('file', new File([content], filename, { type }), filename);
  if (context) form.append('context', JSON.stringify(context));
  if (strict !== undefined) form.append('strict', strict);

  const url = `https://test.imajin.ai/media/api/assets${compact ? '?compact=1' : ''}`;
  return new Request(url, {
    method: 'POST',
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined,
    body: form,
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockVerifyAppToken.mockResolvedValue(null);
  mockIdentityLimit.mockResolvedValue([{ tier: 'soft', uploadLimitMb: 50 }]);
  mockCreateAsset.mockResolvedValue({
    asset: {
      id: 'asset_new',
      filename: 'newsletter.md',
      mimeType: 'text/markdown',
      size: 42,
      hash: 'deadbeef',
      cid: 'bafytest',
      storagePath: '/mnt/media/x/assets/asset_new.md',
      fairManifest: {},
      createdAt: new Date('2026-08-01T00:00:00Z'),
    },
    deduplicated: false,
  });
});

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('POST /media/api/assets — agreement privacy (#2998)', () => {
  it('returns recipient_permission and a human message for missing sharing authority', async () => {
    mockCreateAsset.mockRejectedValueOnce(new RecipientPermissionError());
    const response = await POST(uploadRequest());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: 'recipient_permission', error: 'Sharing permission is required to change recipients' });
  });
  it('does not reuse another owner asset and overrides public context for a signed document', async () => {
    const res = await POST(uploadRequest({
      filename: 'agreement.txt', type: 'text/plain',
      context: { app: 'auth', feature: 'signed', access: 'public' },
    }));
    expect(res.status).toBe(201);
    expect(mockCreateAsset).toHaveBeenCalledWith(expect.objectContaining({ dedup: false, access: 'private' }));
  });
  it('preserves default dedup behavior for unrelated uploads', async () => {
    await POST(uploadRequest({ context: { app: 'profile' } }));
    expect(mockCreateAsset.mock.calls[0][0]).not.toHaveProperty('dedup');
    expect(mockCreateAsset.mock.calls[0][0]).not.toHaveProperty('access');
  });
});

describe('POST /media/api/assets — JSON MIME allowlist (#2889)', () => {
  it.each(['application/json', 'application/octet-stream'])(
    'accepts a survey.json upload sent as %s with 201',
    async (type) => {
      const res = await POST(uploadRequest({
        content: '{"survey":"legacy"}',
        filename: 'survey.json',
        type,
        context: { app: 'dykil', feature: 'signed' },
      }));

      expect(res.status).toBe(201);
      expect(mockCreateAsset).toHaveBeenCalledWith(expect.objectContaining({
        filename: 'survey.json',
        mimeType: 'application/json',
        buffer: Buffer.from('{"survey":"legacy"}'),
      }));
    },
  );

  it.each(['application/x-msdownload', 'application/json-patch+json'])(
    'rejects %s with 415 even with a .json filename',
    async (type) => {
      const res = await POST(uploadRequest({ filename: 'survey.json', type }));

      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({ error: `MIME type ${type} is not allowed` });
      expect(mockCreateAsset).not.toHaveBeenCalled();
    },
  );
});

describe('POST /media/api/assets — article frontmatter guard (#1542)', () => {
  it('warns and flags articleProjection: null for article-context markdown with no header', async () => {
    const res = await POST(uploadRequest({ context: { app: 'article' } }));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBe('asset_new');
    expect(body.articleProjection).toBeNull();
    expect(body.warning).toBe(
      'article-context markdown has no frontmatter title — metadata.article will be null; asset will NOT render as an article',
    );
    // Warn-only by default: the asset is still created.
    expect(mockCreateAsset).toHaveBeenCalledTimes(1);
  });

  it('carries the warning on the dedup response too', async () => {
    mockCreateAsset.mockResolvedValueOnce({
      asset: {
        id: 'asset_existing',
        filename: 'newsletter.md',
        mimeType: 'text/markdown',
        size: 42,
        hash: 'deadbeef',
        cid: 'bafytest',
      },
      deduplicated: true,
    });

    const res = await POST(uploadRequest({ context: { feature: 'article' } }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.deduplicated).toBe(true);
    expect(body.articleProjection).toBeNull();
    expect(body.warning).toContain('will NOT render as an article');
  });

  it('stays silent when the markdown carries valid frontmatter', async () => {
    const res = await POST(uploadRequest({ content: WITH_HEADER, context: { app: 'article' } }));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.warning).toBeUndefined();
    expect('articleProjection' in body).toBe(false);
  });

  it('leaves plain-note uploads completely unaffected', async () => {
    const res = await POST(uploadRequest());

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.warning).toBeUndefined();
    expect('articleProjection' in body).toBe(false);
  });

  it('rejects with 400 under strict, without creating the asset', async () => {
    const res = await POST(uploadRequest({ context: { app: 'article' }, strict: 'true' }));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('will NOT render as an article');
    expect(body.articleProjection).toBeNull();
    expect(mockCreateAsset).not.toHaveBeenCalled();
  });

  it('strict does not block a plain-note upload', async () => {
    const res = await POST(uploadRequest({ strict: 'true' }));

    expect(res.status).toBe(201);
    expect(mockCreateAsset).toHaveBeenCalledTimes(1);
  });
});

// ─── ?compact=1 (#2282 item 5) ───────────────────────────────────────────────

describe('POST /media/api/assets — ?compact=1', () => {
  it('returns only { id, url, hash, size, mimeType } on a clean upload', async () => {
    const res = await POST(uploadRequest({ content: WITH_HEADER, compact: true }));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['hash', 'id', 'mimeType', 'size', 'url']);
    expect(body.id).toBe('asset_new');
    expect(body.hash).toBe('deadbeef');
    expect(body.size).toBe(42);
    expect(body.mimeType).toBe('text/markdown');
    expect(body.url).toContain('asset_new');
  });

  it('adds warning (and nothing else extra) when the frontmatter guard trips', async () => {
    const res = await POST(uploadRequest({ context: { app: 'article' }, compact: true }));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['hash', 'id', 'mimeType', 'size', 'url', 'warning']);
    expect(body.warning).toContain('will NOT render as an article');
  });

  it('stays under 300 bytes serialized', async () => {
    const res = await POST(uploadRequest({ content: WITH_HEADER, compact: true }));
    const text = await res.text();
    expect(text.length).toBeLessThanOrEqual(300);
  });

  it('applies to the dedup (200) response too', async () => {
    mockCreateAsset.mockResolvedValueOnce({
      asset: {
        id: 'asset_existing',
        filename: 'newsletter.md',
        mimeType: 'text/markdown',
        size: 42,
        hash: 'deadbeef',
        cid: 'bafytest',
      },
      deduplicated: true,
    });

    const res = await POST(uploadRequest({ content: WITH_HEADER, compact: true }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['hash', 'id', 'mimeType', 'size', 'url']);
  });
});

// ─── Auth modes (#2393) ──────────────────────────────────────────────────────

describe('POST /media/api/assets — auth modes (#2393)', () => {
  it('keeps the authenticated uploader distinct from its on-behalf-of owner (#2276)', async () => {
    vi.mocked(requireAuth).mockResolvedValueOnce({
      identity: { id: 'did:imajin:agent', actingFor: 'did:imajin:principal', scope: 'actor' },
    });

    expect((await POST(uploadRequest())).status).toBe(201);
    expect(mockCreateAsset).toHaveBeenCalledWith(expect.objectContaining({
      ownerDid: 'did:imajin:principal',
      uploadedBy: 'did:imajin:agent',
    }));
  });
  it('resolves owner/uploadedBy from the session identity on the cookie path', async () => {
    const res = await POST(uploadRequest());

    expect(res.status).toBe(201);
    expect(mockVerifyAppToken).not.toHaveBeenCalled();
    expect(mockCreateAsset).toHaveBeenCalledWith(
      expect.objectContaining({ ownerDid: 'did:imajin:owner', uploadedBy: 'did:imajin:owner' }),
    );
  });

  it('accepts a scoped app-token carrying media:write and resolves owner/uploadedBy to its sub', async () => {
    mockVerifyAppToken.mockResolvedValueOnce(appToken(APP_TOKEN_WRITE_ONLY));

    const res = await POST(uploadRequest({ bearer: 'scoped-app-token' }));

    expect(res.status).toBe(201);
    expect(vi.mocked(requireAuth)).not.toHaveBeenCalled();
    expect(mockCreateAsset).toHaveBeenCalledWith(
      expect.objectContaining({ ownerDid: 'did:imajin:app-user', uploadedBy: 'did:imajin:app-user' }),
    );
  });

  it('rejects a scoped app-token that lacks media:write with 403, without creating the asset', async () => {
    mockVerifyAppToken.mockResolvedValueOnce(appToken(APP_TOKEN_NO_SCOPES));

    const res = await POST(uploadRequest({ bearer: 'read-only-app-token' }));

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toContain('media:write');
    expect(vi.mocked(requireAuth)).not.toHaveBeenCalled();
    expect(mockCreateAsset).not.toHaveBeenCalled();
  });

  it("rejects a scoped app-token minted with only media:read (never falls back to session auth)", async () => {
    mockVerifyAppToken.mockResolvedValueOnce(appToken(['media:read']));

    const res = await POST(uploadRequest({ bearer: 'read-only-app-token' }));

    expect(res.status).toBe(403);
    expect(vi.mocked(requireAuth)).not.toHaveBeenCalled();
    expect(mockCreateAsset).not.toHaveBeenCalled();
  });

  it('falls back to session auth when the bearer does not verify as a scoped app-token', async () => {
    mockVerifyAppToken.mockResolvedValueOnce(null);

    const res = await POST(uploadRequest({ bearer: 'legacy-pat-or-garbage' }));

    expect(res.status).toBe(201);
    expect(vi.mocked(requireAuth)).toHaveBeenCalledTimes(1);
    expect(mockCreateAsset).toHaveBeenCalledWith(
      expect.objectContaining({ ownerDid: 'did:imajin:owner', uploadedBy: 'did:imajin:owner' }),
    );
  });

  it('returns 401 when neither a scoped app-token nor session auth verifies', async () => {
    // No Authorization header on this request at all, so verifyAppToken is
    // never even called — the default beforeEach stub already covers that.
    vi.mocked(requireAuth).mockResolvedValueOnce({ error: 'Not authenticated', status: 401 });

    const res = await POST(uploadRequest());

    expect(res.status).toBe(401);
    expect(mockCreateAsset).not.toHaveBeenCalled();
  });
});
