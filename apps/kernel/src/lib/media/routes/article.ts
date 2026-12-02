import { NextRequest, NextResponse } from "next/server";
import { readFile } from "node:fs/promises";
import { db, assets } from "@/src/db";
import { requireAuth, resolveActingDid } from "@imajin/auth";
import { eq } from "drizzle-orm";
import { createLogger } from "@imajin/logger";
import * as bus from "@imajin/bus";
import { corsHeaders } from "@/src/lib/kernel/cors";
import { buildArticleBlock, type ArticleInput } from "../article-core";
import { composeArticleFile, parseFrontmatter } from "../frontmatter";
import { updateAssetContent } from "@/src/lib/media/update-asset";
import { buildAssetViewUrl } from "@/src/lib/media/view-url";
import { parseRecipients } from "../frontmatter-recipients";
import { requireMediaSharePermission } from "../require-media-auth";

const log = createLogger("kernel");

async function readArticleContent(storagePath: string, requestedRecipients: unknown) {
  const raw = await readFile(storagePath, "utf-8");
  const parsed = parseFrontmatter(raw);
  let recipients: string[] | undefined;
  if (requestedRecipients !== undefined || parsed.data.recipients !== undefined) {
    recipients = parseRecipients(requestedRecipients === undefined ? parsed.data.recipients : requestedRecipients);
  }
  return { body: parsed.body, recipients };
}

export async function patchArticle(
  request: NextRequest,
  id: string
): Promise<Response> {
  const cors = corsHeaders(request);

  // 1. Auth
  const authResult = await requireAuth(request, { service: 'media' });
  if ("error" in authResult) {
    return NextResponse.json(
      { error: authResult.error },
      { status: authResult.status, headers: cors }
    );
  }
  const requesterDid = resolveActingDid(authResult.identity);

  // 2. Parse body
  let body: ArticleInput & { recipients?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: 400, headers: cors }
    );
  }

  const built = buildArticleBlock(body);
  if ("error" in built) {
    return NextResponse.json({ error: built.error }, { status: 400, headers: cors });
  }
  const article = built.block;

  // 3. Load asset
  let asset;
  try {
    [asset] = await db.select().from(assets).where(eq(assets.id, id)).limit(1);
  } catch (err) {
    log.error({ err: String(err) }, "DB lookup failed");
    return NextResponse.json(
      { error: "Database failure" },
      { status: 500, headers: cors }
    );
  }

  if (asset?.status !== "active") {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers: cors });
  }

  if (asset.ownerDid !== requesterDid) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: cors });
  }

  // Immutability guard
  if (asset.immutable) {
    return NextResponse.json({ error: "Immutable asset — article metadata cannot be modified" }, { status: 403, headers: cors });
  }

  // 4. Validate mime type
  if (asset.mimeType !== "text/markdown") {
    return NextResponse.json(
      { error: "Asset must be text/markdown to publish as an article" },
      { status: 400, headers: cors }
    );
  }

  // 5. Read the current file body — frontmatter is regenerated, body preserved.
  let currentBody = "";
  let recipients: string[] | undefined;
  try {
    const current = await readArticleContent(asset.storagePath, body.recipients);
    currentBody = current.body;
    recipients = current.recipients;
  } catch {
    log.warn({ assetId: id }, "Could not read or validate article addressing");
    return NextResponse.json({ error: "Could not read or validate article recipients" }, { status: 400, headers: cors });
  }

  // 6. Write frontmatter into the file as a new version. The shared content-write
  //    path re-derives metadata.article from the bytes we just wrote, so the DB
  //    projection is never updated independently (single direction of truth).
  const result = await updateAssetContent({
    assetId: id,
    requesterDid,
    content: composeArticleFile(article, currentBody, recipients),
    requireTextMime: true,
    authorizeRecipients: () => requireMediaSharePermission(request),
  });
  if (!result.ok) {
    const statusByCode = {
      not_found: 404,
      forbidden: 403,
      recipient_permission: 403,
      immutable: 403,
      unsupported_media: 400,
      storage_failed: 500,
      db_failed: 500,
      article_frontmatter_required: 400,
      invalid_document: 400,
      signing_failed: 500,
    } as const;
    return NextResponse.json({ error: result.message, ...(result.code === 'recipient_permission' ? { code: result.code } : {}) }, { status: statusByCode[result.code], headers: cors });
  }

  // 7. Emit bus event (best-effort)
  try {
    await bus.publish("asset.article.published", {
      issuer: requesterDid,
      subject: asset.ownerDid,
      scope: "media",
      payload: {
        assetId: id,
        slug: article.slug,
        title: article.title,
        status: article.status,
        date: article.date,
      },
    });
  } catch (err) {
    log.error({ err: String(err), assetId: id }, "Bus event publish failed (non-fatal)");
  }

  // 8. Return updated asset (metadata.article already re-derived on write).
  const baseUrl =
    process.env.NEXT_PUBLIC_BASE_URL || process.env.MEDIA_PUBLIC_URL || new URL(request.url).origin;
  return NextResponse.json(
    { ...result.asset, viewUrl: buildAssetViewUrl(baseUrl, id) },
    { status: 200, headers: cors }
  );
}
