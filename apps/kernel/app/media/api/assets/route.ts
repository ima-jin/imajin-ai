import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { db, assets, identities, type Asset } from "@/src/db";
import { requireMediaAuth, mediaAuthErrorResponse, requireMediaSharePermission } from "@/src/lib/media/require-media-auth";
import { corsHeaders } from "@/src/lib/kernel/cors";
import { eq, and, sql, ilike, like, type SQL } from "drizzle-orm";
import { rateLimit, getClientIP } from "@imajin/config";
import { createLogger } from "@imajin/logger";
import { createAsset, inferMime, isAllowedMime, type AssetContext } from "@/src/lib/media/create-asset";
import { RecipientPermissionError, RecipientValidationError, type RecipientOutcome } from "@/src/lib/media/grant-recipients";
import {
  articleWarningFields,
  checkArticleFrontmatter,
  type ArticleFrontmatterCheck,
} from "@/src/lib/media/article-guard";
import { buildAssetViewUrl } from "@/src/lib/media/view-url";
import { getUploadLimitBytes } from "@/src/lib/media/upload-limits";
import { buildCompactAssetResponse } from "@/src/lib/media/compact-response";

const log = createLogger("kernel");

function uploadFailure(error: unknown, cors: Record<string, string>): NextResponse {
  if (error instanceof RecipientPermissionError || error instanceof RecipientValidationError) {
    return NextResponse.json({ error: error.message, ...(error instanceof RecipientPermissionError ? { code: error.code } : {}) }, {
      status: error instanceof RecipientPermissionError ? 403 : 400, headers: cors,
    });
  }
  log.error({ err: String(error) }, "Asset creation failed");
  return NextResponse.json(
    { error: "Storage failure", detail: String(error) },
    { status: 500, headers: cors }
  );
}
export const dynamic = "force-dynamic";

/** Resolve (and optionally rename) the upload filename. */
function resolveUploadFilename(file: Blob, formData: FormData): string {
  const GENERIC_AUDIO_PATTERN = /^(voice|blob|audio|recording|sound)\./i;
  const base =
    (formData.get("filename") as string | null) ??
    (file as File).name ??
    "upload";
  if (file.type.startsWith("audio/") && GENERIC_AUDIO_PATTERN.test(base)) {
    const ts = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const ext = base.includes(".") ? base.slice(base.lastIndexOf(".")) : "";
    return `Audio_${ts.getFullYear()}_${pad(ts.getMonth() + 1)}_${pad(ts.getDate())}_${pad(ts.getHours())}_${pad(ts.getMinutes())}_${pad(ts.getSeconds())}${ext}`;
  }
  return base;
}

/**
 * Article frontmatter guard for the upload path (#1542).
 *
 * An article-context markdown upload with no usable `---` header projects to
 * `metadata.article = null` and silently becomes a plain note. The projection is
 * unchanged — this only stops it from being silent. Returns a 400 response when
 * the caller opted into the hard gate with the `strict` multipart field, else
 * the warning to attach to the success response (or null when all is well).
 *
 * Plain notes (no article context) never trip this.
 */
function guardArticleUpload(input: {
  mimeType: string;
  buffer: Buffer;
  context: AssetContext | null;
  formData: FormData;
  filename: string;
  cors: Record<string, string>;
}): NextResponse | ArticleFrontmatterCheck | null {
  const { mimeType, buffer, context, formData, filename, cors } = input;
  // Markdown-gated up front so a large binary is never decoded to a string.
  if (mimeType !== "text/markdown") return null;

  const check = checkArticleFrontmatter({ mimeType, content: buffer.toString("utf8"), context });
  if (!check) return null;

  const strict = formData.get("strict");
  if (strict === "true" || strict === "1") {
    return NextResponse.json(
      { error: check.warning, articleProjection: null },
      { status: 400, headers: cors }
    );
  }

  log.warn({ filename, reason: check.reason }, "Article-context markdown upload has no usable frontmatter");
  return check;
}

/**
 * Build the upload response for either the dedup (200) or fresh-create (201)
 * path. Extracted so POST itself stays a linear sequence of guard checks
 * (cognitive-complexity budget) — `?compact=1` (#2282 item 5) is just another
 * branch of this single response builder rather than a fourth `if` inline in
 * the handler.
 */
function buildUploadResponse(input: {
  recipients?: RecipientOutcome;
  asset: Asset;
  deduplicated: boolean;
  url: string;
  articleWarning: ArticleFrontmatterCheck | null;
  compact: boolean;
  cors: Record<string, string>;
}): NextResponse {
  const { asset, deduplicated, url, articleWarning, compact, cors } = input;
  const outcome = input.recipients ? { recipients: input.recipients } : {};
  const status = deduplicated ? 200 : 201;

  if (compact) {
    return NextResponse.json({ ...buildCompactAssetResponse(asset, url, articleWarning), ...outcome }, { status, headers: cors });
  }

  if (deduplicated) {
    return NextResponse.json(
      {
        id: asset.id,
        url,
        viewUrl: url,
        filename: asset.filename,
        mimeType: asset.mimeType,
        size: asset.size,
        hash: asset.hash,
        ...(asset.cid ? { cid: asset.cid } : {}),
        deduplicated: true,
        ...articleWarningFields(articleWarning),
      },
      { status, headers: cors }
    );
  }

  return NextResponse.json(
    {
      id: asset.id,
      url,
      viewUrl: url,
      filename: asset.filename,
      mimeType: asset.mimeType,
      size: asset.size,
      hash: asset.hash,
      storagePath: asset.storagePath,
      fairManifest: asset.fairManifest,
      createdAt: asset.createdAt,
      ...outcome,
      ...articleWarningFields(articleWarning),
    },
    { status, headers: cors }
  );
}

interface ListOwner {
  ownerDid: string;
  isAgentQuery: boolean;
  isAnonymous?: boolean;
}

/** A failed authentication may only fall back to a DID-scoped public listing. */
function anonymousListOwner(
  request: NextRequest,
  searchParams: URLSearchParams,
  authError: { error: string; status: number },
  cors: Record<string, string>
): ListOwner | NextResponse {
  const did = searchParams.get("did")?.trim();
  if (authError.status !== 401 || !did) return mediaAuthErrorResponse(authError, cors);

  const rl = rateLimit(`media:assets:anonymous:${getClientIP(request)}`, 60, 60_000);
  if (rl.limited) {
    return NextResponse.json(
      { error: "Too many requests", retryAfter: rl.retryAfter },
      { status: 429, headers: { ...cors, "Retry-After": String(rl.retryAfter) } }
    );
  }
  return { ownerDid: did, isAgentQuery: true, isAnonymous: true };
}

/** Resolve listing scope without weakening authenticated authorization failures. */
async function resolveListOwnerDid(
  request: NextRequest,
  searchParams: URLSearchParams,
  cors: Record<string, string>
): Promise<ListOwner | NextResponse> {
  const internalApiKey = process.env.MEDIA_INTERNAL_API_KEY;
  const authHeader = request.headers.get("Authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

  if (
    bearerToken &&
    internalApiKey &&
    bearerToken.length === internalApiKey.length &&
    timingSafeEqual(Buffer.from(bearerToken), Buffer.from(internalApiKey))
  ) {
    const ownerDidHeader = request.headers.get("X-Owner-DID");
    if (!ownerDidHeader) {
      return NextResponse.json({ error: "X-Owner-DID header required" }, { status: 400, headers: cors });
    }
    return { ownerDid: ownerDidHeader, isAgentQuery: false };
  }

  // #2648: accepts a scoped app-token (requires `media:read`) alongside the
  // pre-existing session cookie / legacy Bearer PAT — additive, see
  // requireMediaAuth's own docblock.
  const authResult = await requireMediaAuth(request, "media:read");
  if ("error" in authResult) {
    return anonymousListOwner(request, searchParams, authResult, cors);
  }
  const { auth } = authResult;
  const didParam = searchParams.get("did");
  // Compare with the authenticated effective owner, including validated
  // act-as delegation, rather than the admin/agent's raw identity.
  if (didParam && didParam !== auth.did) {
    return { ownerDid: didParam, isAgentQuery: true };
  }
  return { ownerDid: auth.did, isAgentQuery: false };
}

/**
 * Filter conditions on the upload context persisted at
 * `assets.metadata.context` (#2648) — `context_app` / `context_feature`.
 * Values are bound as parameters; an absent/empty param adds no condition.
 */
function contextFilterConditions(searchParams: URLSearchParams): SQL[] {
  const conditions: SQL[] = [];
  const contextApp = searchParams.get("context_app");
  const contextFeature = searchParams.get("context_feature");
  if (contextApp) {
    conditions.push(sql`${assets.metadata}->'context'->>'app' = ${contextApp}`);
  }
  if (contextFeature) {
    conditions.push(sql`${assets.metadata}->'context'->>'feature' = ${contextFeature}`);
  }
  return conditions;
}
/** Anonymous callers cannot bypass SQL pagination with NaN or negative values. */
function anonymousPageValue(value: string | null, fallback: number, min: number, max: number): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

/** Allowlist, never spread a DB row or arbitrary owner-supplied metadata. */
function publicAssetDescriptor(asset: Asset) {
  return {
    id: asset.id,
    ownerDid: asset.ownerDid,
    filename: asset.filename,
    mimeType: asset.mimeType,
    size: asset.size,
    hash: asset.hash,
    createdAt: asset.createdAt,
    updatedAt: asset.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// POST /api/assets — upload a file
// ---------------------------------------------------------------------------
export async function POST(request: NextRequest) {
  const cors = corsHeaders(request);

  const ip = getClientIP(request);
  const rl = rateLimit(`media-api-assets:${ip}`, 20, 60_000);
  if (rl.limited) {
    return NextResponse.json(
      { error: "Too many requests", retryAfter: rl.retryAfter },
      { status: 429, headers: { ...cors, "Retry-After": String(rl.retryAfter) } }
    );
  }

  // #2393: accepts a scoped app-token (Authorization: Bearer, minted via
  // POST /auth/api/tokens/app, requires the `media:write` scope) alongside
  // the pre-existing session cookie / legacy Bearer PAT — additive, see
  // requireMediaAuth's own docblock.
  const authResult = await requireMediaAuth(request, "media:write");
  if ("error" in authResult) {
    return mediaAuthErrorResponse(authResult, cors);
  }
  const { auth } = authResult;
  const ownerDid = auth.did;
  // Attribution: the raw authenticated identity's own DID when session/legacy
  // auth carries actingFor delegation (an agent uploading on a human's
  // behalf); a scoped app-token has no separate delegate identity to
  // attribute to — its `sub` IS the uploader.
  const uploadedBy = auth.identity?.id ?? auth.did;

  // Fetch full identity row to get uploadLimitMb — looked up by the raw
  // authenticated identity when session/legacy auth carries delegation (its
  // own tier governs the upload, matching pre-#2393 behavior), or by the
  // resolved owner DID for a scoped app-token (no separate identity to prefer).
  const [identityRow] = await db
    .select({ tier: identities.tier, uploadLimitMb: identities.uploadLimitMb })
    .from(identities)
    .where(eq(identities.id, uploadedBy))
    .limit(1);
  const uploadLimitBytes = getUploadLimitBytes(identityRow ?? { tier: auth.identity?.tier });

  // Parse multipart form data
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ error: "Invalid multipart data" }, { status: 400 });
  }

  const file = formData.get("file");
  if (!file || !(file instanceof Blob)) {
    return NextResponse.json({ error: "Missing file field" }, { status: 400 });
  }

  // Size check
  const limitMb = Math.round(uploadLimitBytes / (1024 * 1024));
  if (file.size > uploadLimitBytes) {
    return NextResponse.json(
      { error: `File exceeds ${limitMb} MB limit` },
      { status: 413 }
    );
  }

  // Extract original filename first (needed for MIME inference);
  // generic audio blobs are renamed to a timestamped format.
  const originalName = resolveUploadFilename(file, formData);

  // MIME check — infer from extension if browser sent octet-stream
  const mimeType = inferMime(file.type, originalName);
  if (!isAllowedMime(mimeType)) {
    return NextResponse.json(
      { error: `MIME type ${mimeType} is not allowed` },
      { status: 415 }
    );
  }

  // Parse optional context (for auto-folder assignment + access override)
  let context: { app?: string; feature?: string; entityId?: string; access?: string } | null = null;
  const contextRaw = formData.get("context");
  if (contextRaw && typeof contextRaw === "string") {
    try { context = JSON.parse(contextRaw); } catch { /* ignore bad JSON */ }
  }

  // Read file bytes and hand off to the shared create pipeline (#1170). The
  // route owns HTTP concerns (auth, multipart, tier/size, MIME inference);
  // createAsset owns hashing/CID, dedup, storage, .fair signing, DB insert,
  // DFOS anchor, auto-folder, and classification.
  const buffer = Buffer.from(await file.arrayBuffer());

  // #1542 — run before createAsset so `strict` rejects without storing anything.
  const guard = guardArticleUpload({ mimeType, buffer, context, formData, filename: originalName, cors });
  if (guard instanceof NextResponse) return guard;
  const articleWarning = guard;

  const baseUrl =
    process.env.NEXT_PUBLIC_BASE_URL || process.env.MEDIA_PUBLIC_URL || new URL(request.url).origin;

  let result;
  try {
    result = await createAsset({
      ownerDid,
      uploadedBy,
      buffer,
      filename: originalName,
      mimeType,
      context,
      baseUrl,
      authorizeRecipients: () => requireMediaSharePermission(request),
      ...(context?.app === "auth" && context.feature === "signed"
        ? { dedup: false, access: "private" }
        : {}),
    });
  } catch (err) {
    return uploadFailure(err, cors);
  }

  const { asset, deduplicated } = result;
  const url = buildAssetViewUrl(baseUrl, asset.id);
  const compact = new URL(request.url).searchParams.get("compact") === "1";

  return buildUploadResponse({ asset, deduplicated, url, articleWarning, compact, cors, recipients: result.recipients });
}

// ---------------------------------------------------------------------------
// GET /api/assets — own library, or a DID-scoped public listing
// ---------------------------------------------------------------------------
export async function GET(request: NextRequest) {
  const cors = corsHeaders(request);

  const { searchParams } = new URL(request.url);
  const ownerInfo = await resolveListOwnerDid(request, searchParams, cors);
  if (ownerInfo instanceof NextResponse) return ownerInfo;
  const { ownerDid, isAgentQuery, isAnonymous } = ownerInfo;

  const search = searchParams.get("search");      // filename search
  const type = searchParams.get("type");          // e.g. "image"
  const order = searchParams.get("order") || "desc";
  const limit = isAnonymous
    ? anonymousPageValue(searchParams.get("limit"), 50, 1, 200)
    : Math.min(Number.parseInt(searchParams.get("limit") || "50", 10), 200);
  const offset = isAnonymous
    ? anonymousPageValue(searchParams.get("offset"), 0, 0, 2_147_483_647)
    : Number.parseInt(searchParams.get("offset") || "0", 10);

  try {
    const { desc: drizzleDesc, asc: drizzleAsc } = await import("drizzle-orm");

    // Build where conditions
    const conditions = [eq(assets.ownerDid, ownerDid), eq(assets.status, "active")];

    // If querying another DID's assets, restrict to public ones
    if (isAgentQuery) {
      // Match getAccessType's explicit string/object public forms. Missing,
      // null and unknown access fail closed, as on the single-asset read.
      conditions.push(sql`(
        ${assets.fairManifest}->'access' = '"public"'::jsonb
        OR ${assets.fairManifest}->'access'->>'type' = 'public'
      )`);
    }

    // DB-level MIME prefix and filename filters
    if (type) conditions.push(like(assets.mimeType, `${type}/%`));
    if (search) {
      const literalSearch = search.replaceAll(/[\\%_]/g, String.raw`\$&`);
      conditions.push(ilike(assets.filename, `%${literalSearch}%`));
    }

    // Upload-context filters (#2648)
    conditions.push(...contextFilterConditions(searchParams));

    const rows = await db
      .select()
      .from(assets)
      .where(and(...conditions))
      .orderBy(
        order === "asc"
          ? drizzleAsc(assets.createdAt)
          : drizzleDesc(assets.createdAt)
      )
      .limit(limit)
      .offset(offset);

    const listedAssets = isAgentQuery ? rows.map(publicAssetDescriptor) : rows;
    return NextResponse.json({ assets: listedAssets, limit, offset, count: rows.length }, { headers: cors });
  } catch (err) {
    log.error({ err: String(err) }, "DB query failed");
    return NextResponse.json(
      { error: "Database failure", ...(!isAnonymous && { detail: String(err) }) },
      { status: 500, headers: cors }
    );
  }
}

export { corsOptions as OPTIONS } from '@/src/lib/kernel/cors';
