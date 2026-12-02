import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { safeExtension } from "@/src/lib/media/safe-path";
import { nanoid } from "nanoid";
import { eq, and, sql } from "drizzle-orm";
import { db, assets, assetFolders, attestations, type Asset } from "@/src/db";
import { getOrCreateSystemFolder } from '@/src/lib/media/folders';
import { hexToBytes } from "@imajin/auth";
import { classifyAsset } from "@/src/lib/media/classify";
import { createLogger } from "@imajin/logger";
import { getDefaultManifest, signManifest, canonicalize } from "@imajin/fair";
import { publishContentEvent } from "@imajin/dfos";
import { computeCid } from "@imajin/cid";
import { blobStore } from "@/src/lib/media/blob-store-lore";
import { deriveArticleProjection, mergeArticleMetadata } from "@/src/lib/media/article-core";
import { emitUploadAttestation } from "@/src/lib/media/emit-upload-attestation";
import { resolveContextFolder } from '@/src/lib/media/context-folder';
import { signLegalEntityDocument, prepareLegalEntityChange } from './control-document';
import { recipientsFromContent, syncRecipients } from './frontmatter-recipients';
import { authorizeRecipients, type RecipientOutcome } from './grant-recipients';

const log = createLogger("kernel");

const MEDIA_ROOT = process.env.MEDIA_ROOT || "/mnt/media";


const ALLOWED_MIME_PREFIXES = ["image/", "audio/", "video/", "text/"];
const ALLOWED_MIME_EXACT = new Set(["application/pdf", "application/json"]);

/** Map file extensions to MIME types for files browsers send as octet-stream. */
const EXT_TO_MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".xml": "text/xml",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

/** Infer a usable MIME type from the browser-supplied type + filename. */
export function inferMime(browserMime: string, filename: string): string {
  if (browserMime && browserMime !== "application/octet-stream") {
    return browserMime;
  }
  const ext = /\.[a-z0-9]+$/.exec(filename.toLowerCase())?.[0] ?? "";
  return EXT_TO_MIME[ext] || browserMime || "application/octet-stream";
}
async function validateCreateRecipients(input: CreateAssetInput): Promise<string[]> {
  const content = input.mimeType === 'text/markdown' ? input.buffer.toString('utf8') : '';
  const recipients = recipientsFromContent(content, input.mimeType);
  if (recipients.length && isImmutableAsset(input)) throw new Error('Immutable assets cannot carry recipients');
  if (recipients.length) await authorizeRecipients(input.authorizeRecipients);
  return recipients;
}
async function applyCreateRecipients(record: Asset, input: CreateAssetInput, recipients: string[], onOutcome: (outcome: RecipientOutcome) => void): Promise<Asset> {
  if (!recipients.length) return record;
  return syncRecipients(record, input.buffer.toString('utf8'), '', resolveBaseUrl(input.baseUrl), false, { onOutcome });
}

/** Allowlist check for stored MIME types. */
export function isAllowedMime(mime: string): boolean {
  if (ALLOWED_MIME_EXACT.has(mime)) return true;
  return ALLOWED_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
}

/** Replace chars that are unsafe on most filesystems. */
function didToPath(did: string): string {
  return did.replaceAll(":", "_").replaceAll(/[^a-zA-Z0-9._@-]/g, "_");
}

/** Upload context — auto-folder assignment + access override. */
export interface AssetContext {
  app?: string;
  feature?: string;
  entityId?: string;
  access?: string;
}

export interface CreateAssetInput {
  /** Called before storage when the uploaded header would disclose content. */
  authorizeRecipients?: () => Promise<void>;
  /** Reserved authored control record: private, signed, immutable to generic media tools. */
  controlDocument?: 'legal-entity';
  /** Owner DID the asset is pinned to. */
  ownerDid: string;
  /** Actual uploader DID (audit trail). Defaults to ownerDid when omitted. */
  uploadedBy?: string;
  /** Raw file bytes. */
  buffer: Buffer;
  /** Original filename (used for extension + display). */
  filename: string;
  /** Resolved MIME type (already inferred by the caller). */
  mimeType: string;
  /** Optional upload context (auto-folder + access inference). */
  context?: AssetContext | null;
  /**
   * Explicit access level override. Takes precedence over context-derived
   * access. MCP write tools pass 'private' so created assets never inherit a
   * public-implying app context.
   */
  access?: string;
  /** Base URL for the DFOS manifest anchor (falls back to env when omitted). */
  baseUrl?: string;
  /**
   * When true (HTTP upload), return an existing asset on content (CID/hash)
   * match. When false (MCP write tools), ALWAYS create a fresh, owner-pinned
   * asset with a new id + `.fair` — create-only semantics (#1170). Lore still
   * dedupes storage chunks transparently. Defaults to true.
   */
  dedup?: boolean;
  /** Run fire-and-forget classification after insert. Defaults to true. */
  classify?: boolean;
  /** Authored control-plane records are immutable and staged until their transaction commits. */
  immutable?: boolean;
  status?: 'active' | 'processing';
  /** Staged control-plane records commit their row and signed provenance together. */
  tx?: Pick<typeof db, 'insert'>;
}

export interface CreateAssetResult {
  recipients?: RecipientOutcome;
  asset: Asset;
  /** True when an existing asset was returned instead of creating a new one. */
  deduplicated: boolean;
}

/** .fair access levels supported by the manifest template. */
type AccessType = "public" | "private" | "trust-graph" | "conversation";

/** Resolve the .fair access level (explicit override → context → app rule → private). */
function deriveAccessLevel(context: AssetContext | null | undefined, override?: string): AccessType {
  if (override) return override as AccessType;
  if (context?.access) return context.access as AccessType;
  const app = context?.app;
  if (app === "chat") return "conversation";
  if (app === "market" || app === "profile" || app === "events" || app === "www") return "public";
  return "private";
}

function resolveBaseUrl(explicit?: string): string {
  return explicit || process.env.NEXT_PUBLIC_BASE_URL || process.env.MEDIA_PUBLIC_URL || "";
}

/**
 * Create a media asset: content hashing + CID, optional dedup, signed `.fair`
 * manifest, local + Lore storage, DB row, DFOS anchor, auto-folder, and async
 * classification.
 *
 * Extracted from POST /media/api/assets (#1170) so both the HTTP upload route
 * and the in-process MCP write tools share one create path (mirrors the read
 * side's queries.ts / read-access.ts split). The route keeps HTTP concerns
 * (auth, multipart parse, tier/size limits, MIME inference); this owns the
 * create pipeline.
 */
/**
 * CID-first global dedup (then legacy hash+owner). Returns an existing active
 * asset if the same content was already stored, else null. Extracted to keep
 * createAsset under the cognitive-complexity bound.
 */
async function findDedupTarget(cid: string, hash: string, ownerDid: string): Promise<Asset | null> {
  const [existingByCid] = await db
    .select()
    .from(assets)
    .where(and(eq(assets.cid, cid), eq(assets.status, "active")))
    .limit(1);

  if (existingByCid) {
    if (existingByCid.ownerDid !== ownerDid) {
      log.info(
        { cid, originalOwner: existingByCid.ownerDid, newUploader: ownerDid, assetId: existingByCid.id },
        "Cross-DID dedup: provenance attributed to original creator (#1122 §2 — default-on, no opt-out in v1)",
      );
    }
    return existingByCid;
  }

  // Backward-compat: hash + owner dedup for pre-CID assets.
  const [existingByHash] = await db
    .select()
    .from(assets)
    .where(and(eq(assets.hash, hash), eq(assets.ownerDid, ownerDid), eq(assets.status, "active"), sql`${assets.cid} IS NULL`))
    .limit(1);

  return existingByHash ?? null;
}

/** Auto-assign a freshly-created asset to a system folder based on context (non-fatal). */
async function autoAssignContextFolder(assetId: string, ownerDid: string, context: CreateAssetInput['context']): Promise<void> {
  if (!context) return;
  try {
    const folderConfig = await resolveContextFolder(context);
    if (!folderConfig) return;
    const folderId = await getOrCreateSystemFolder(ownerDid, folderConfig.name, folderConfig.icon);
    await db.insert(assetFolders).values({ assetId, folderId }).onConflictDoNothing();
  } catch (err) {
    log.error({ err: String(err) }, "Auto-folder assignment failed (non-fatal)");
  }
}

/**
 * Re-derive metadata.article from a markdown upload's YAML frontmatter (#1244).
 *
 * Frontmatter is the source of truth (#1193). Safe to call unconditionally for
 * all markdown uploads — deriveArticleProjection is a no-op (returns
 * { article: null }) when the file has no valid article header (plain notes).
 * Non-fatal: on failure the original metadata is returned unchanged.
 */
async function applyArticleProjection(
  assetId: string,
  buffer: Buffer,
  metadata: unknown,
): Promise<unknown> {
  try {
    const fileContent = buffer.toString("utf8");
    const { article } = await deriveArticleProjection(assetId, fileContent, metadata);
    if (article === null) return metadata;
    return mergeArticleMetadata(metadata, article);
  } catch (err) {
    log.error({ err: String(err), assetId }, "Article frontmatter projection failed (non-fatal)");
    return metadata;
  }
}

function validateStagedAsset(input: CreateAssetInput): void {
  if (!input.tx || !input.immutable || input.access !== 'private' || input.dedup !== false || input.classify !== false || input.context || input.controlDocument) {
    throw new Error('Staged assets require a transaction, immutable private access, and no upload side effects');
  }
}
function validateCreateAsset(input: CreateAssetInput): void {
  if (input.status === 'processing') validateStagedAsset(input);
  // Defense-in-depth for non-HTTP callers (the route also 415s before this).
  if (!isAllowedMime(input.mimeType)) {
    throw new Error(`MIME type ${input.mimeType} is not allowed`);
  }
}
async function prepareAssetManifest(input: CreateAssetInput, assetId: string, addressed = false) {
  const { ownerDid, buffer, mimeType } = input;
  const uploadedBy = input.uploadedBy ?? ownerDid;
  const fairManifest = getDefaultManifest(mimeType, ownerDid);
  fairManifest.id = assetId;
  fairManifest.created = new Date().toISOString();
  fairManifest.access = { type: addressed ? 'private' : deriveAccessLevel(input.context, input.access) };

  if (input.controlDocument) {
    const signedManifest = await signLegalEntityDocument(fairManifest, buffer.toString('utf8'), ownerDid, uploadedBy);
    const change = await prepareLegalEntityChange(assetId, ownerDid, uploadedBy, buffer.toString('utf8'), null);
    return { signedManifest, change };
  }
  // Staged bank records carry their own transactional create/revoke provenance.
  if (input.status === 'processing') {
    const { contentSigner } = await import('@/src/lib/media/content-signer');
    fairManifest.integrity = {
      hash: createHash('sha256').update(buffer).digest('hex'), size: buffer.byteLength,
    };
    return { signedManifest: await contentSigner.sign(fairManifest), change: null };
  }
  const platformDid = process.env.PLATFORM_DID;
  const platformKeyHex = process.env.AUTH_PRIVATE_KEY;
  let signedManifest = fairManifest;
  if (platformDid && platformKeyHex) {
    try {
      signedManifest = await signManifest(fairManifest, { did: platformDid, privateKey: hexToBytes(platformKeyHex) });
    } catch (err) {
      log.warn({ err: String(err) }, "Manifest signing failed, using unsigned manifest");
    }
  }
  return { signedManifest, change: null };
}

function isImmutableAsset(input: CreateAssetInput): boolean {
  return Boolean(input.controlDocument || input.immutable);
}
function assetStoragePaths(input: CreateAssetInput, assetId: string) {
  const dirPath = `${MEDIA_ROOT}/${didToPath(input.ownerDid)}/assets`;
  const storagePath = input.controlDocument
    ? `${dirPath}/legal-entity.md`
    : `${dirPath}/${assetId}${safeExtension(input.filename)}`;
  const fairPath = `${dirPath}/${assetId}.fair.json`;
  return { dirPath, storagePath, fairPath };
}

function createMetadata(input: CreateAssetInput): Record<string, unknown> {
  if (input.controlDocument) return { kind: input.controlDocument };
  return input.context ? { context: input.context } : {};
}

async function insertAssetRecord(
  values: typeof assets.$inferInsert,
  change: Awaited<ReturnType<typeof prepareLegalEntityChange>> | null,
  executor: Pick<typeof db, 'insert'> = db,
): Promise<Asset> {
  if (change) {
    return db.transaction(async tx => {
      const [created] = await tx.insert(assets).values(values).returning();
      await tx.insert(attestations).values(change);
      return created;
    });
  }
  const [record] = await executor.insert(assets).values(values).returning();
  return record;
}

export async function createAsset(input: CreateAssetInput): Promise<CreateAssetResult> {
  const {
    ownerDid,
    buffer,
    filename,
    mimeType,
    context = null,
    dedup = true,
    classify = true,
  } = input;
  const uploadedBy = input.uploadedBy ?? ownerDid;
  const staged = input.status === 'processing';
  validateCreateAsset(input);
  const recipients = await validateCreateRecipients(input);

  const assetId = `asset_${nanoid(16)}`;
  const size = buffer.byteLength;

  // SHA-256 (legacy identity) + CID (content-addressed identity, #1122 Layer A).
  const hash = createHash("sha256").update(buffer).digest("hex");
  const cid = await computeCid(new Uint8Array(buffer));

  // ── Dedup (HTTP upload only) ──────────────────────────────────────────────
  if (dedup && !input.controlDocument) {
    const existing = await findDedupTarget(cid, hash, ownerDid);
    if (existing) {
      return { asset: existing, deduplicated: true };
    }
  }

  // Storage path: {MEDIA_ROOT}/{didPath}/assets/{assetId}{ext}
  const { dirPath, storagePath, fairPath } = assetStoragePaths(input, assetId);

  // Legal control records require both signatures before any bytes are changed.
  const { signedManifest, change } = await prepareAssetManifest(
    input, assetId, recipients.length > 0,
  );

  try {
    await mkdir(dirPath, { recursive: true });
    await writeFile(storagePath, buffer);
    await writeFile(fairPath, JSON.stringify(signedManifest, null, 2));
  } catch (err) {
    log.error({ err: String(err) }, "Storage write failed");
    throw new Error(`Storage failure: ${String(err)}`);
  }

  // Register in Lore blob store (non-fatal).
  const blobRef = await blobStore
    .put(ownerDid, storagePath, { assetId, sizeBytes: size })
    .catch((err: unknown) => {
      log.error({ err: String(err), assetId }, "Lore blob store put failed (non-fatal)");
      return null;
    });

  let record: Asset;
  try {
    const values = {
        id: assetId,
        ownerDid,
        uploadedBy,
        filename,
        mimeType,
        size,
        storagePath,
        hash,
        fairManifest: signedManifest,
        fairPath,
        cid,
        loreRef: blobRef?.loreRef ?? null,
        versionCount: 1,
        status: input.status ?? "active",
        metadata: createMetadata(input),
        immutable: isImmutableAsset(input),
      };
    record = await insertAssetRecord(values, change, input.tx);
  } catch (err) {
    log.error({ err: String(err) }, "DB insert failed");
    throw new Error(`Database failure: ${String(err)}`);
  }

  // The control-plane caller activates this row and records signed provenance
  // in its transaction. Never announce or classify a not-yet-committed record.
  if (staged) return { asset: record, deduplicated: false };
  let recipientOutcome: RecipientOutcome | undefined;
  record = await applyCreateRecipients(record, input, recipients, outcome => { recipientOutcome = outcome; });
  // Publish signed manifest to DFOS federation (best-effort, never blocks).
  const baseUrl = resolveBaseUrl(input.baseUrl);
  const manifestUrl = `${baseUrl}/media/api/assets/${assetId}/fair`;
  const manifestDigest = createHash("sha256").update(canonicalize(record.fairManifest ?? signedManifest)).digest("hex");
  try {
    const dfosResult = await publishContentEvent({
      topic: "fair.manifest.published",
      payload: {
        assetId,
        ownerDid,
        manifestDigest: `sha256:${manifestDigest}`,
        manifestUrl,
        fairVersion: (signedManifest as { fair?: string }).fair || "1.1",
        signedAt: new Date().toISOString(),
      },
    });
    if (dfosResult) {
      await db.update(assets).set({ fairDfosEventId: dfosResult.eventId }).where(eq(assets.id, assetId));
    }
  } catch (err) {
    log.error({ err: String(err), assetId }, "DFOS publish failed (non-fatal)");
  }

  // Auto-assign to a system folder based on context (non-fatal).
  await autoAssignContextFolder(assetId, ownerDid, context);

  // ── Article frontmatter projection (#1244) ──────────────────────────────
  // For markdown uploads, re-derive metadata.article from the file's YAML
  // frontmatter (source of truth, #1193). Safe to call unconditionally for
  // all .md files — the helper is a no-op when there is no valid article
  // header (plain notes). Runs before the classification block so
  // existingMeta already includes the article projection when classification
  // merges its result.
  if (mimeType === "text/markdown" && !input.controlDocument) {
    record = { ...record, metadata: await applyArticleProjection(assetId, buffer, record.metadata) };
  }

  // Fire-and-forget async classification.
  if (classify && !input.controlDocument) {
    const existingMeta = record.metadata;
    classifyAsset(buffer, filename, mimeType)
      .then(async (result) => {
        await db
          .update(assets)
          .set({
            classification: result.category,
            classificationConfidence: Math.round(result.confidence * 100),
            metadata: { ...(typeof existingMeta === "object" && existingMeta !== null ? existingMeta : {}), classification: result },
          })
          .where(eq(assets.id, assetId));
      })
      .catch((err: unknown) => log.error({ err: String(err) }, "Classification failed"));
  }

  emitUploadAttestation({
    assetId,
    ownerDid,
    uploadedBy,
    manifestUrl,
    manifestDigest,
    contentHash: hash,
  });

  return { asset: record, deduplicated: false, ...(recipientOutcome ? { recipients: recipientOutcome } : {}) };
}
