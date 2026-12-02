import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { and, eq } from 'drizzle-orm';
import { db, assets, assetFolders, attestations, folders, type Asset } from '@/src/db';
import { forEachSequential } from '@/src/lib/async/sequential';
import { briefFilename, briefNamingContext, briefProject, getBriefFolder, type BriefNamingContext } from './brief-filing';

export interface BriefBackfillResult {
  scanned: number;
  moved: number;
  renamed: number;
  immutableRenameSkipped: number;
  alreadyFiled: number;
  unsorted: number;
  invalid: number;
}

async function existingBriefFolder(ownerDid: string, context: BriefNamingContext) {
  const owned = await db.select().from(folders)
    .where(and(eq(folders.ownerDid, ownerDid), eq(folders.isSystem, true)));
  let parentId: string | null = null;
  for (const name of ['.briefs', 'project', briefProject(context).repo ?? '_unsorted']) {
    const folder = owned.find(row => row.name === name && row.parentId === parentId);
    if (!folder) return undefined;
    parentId = folder.id;
  }
  return parentId;
}

function payloadContext(payload: Record<string, unknown>): BriefNamingContext {
  return {
    title: typeof payload.title === 'string' ? payload.title : undefined,
    runId: typeof payload.runId === 'string' ? payload.runId : undefined,
  };
}

/** Old attestations have no title; inspect their original, hash-verified brief heading. */
async function namingForAsset(asset: Asset, payload: unknown) {
  const record = payload as Record<string, unknown> | null;
  if (record?.hash !== asset.hash || record.assetId !== asset.id || record.storage !== 'full-text') return null;
  const buffer = await readFile(asset.storagePath);
  if (createHash('sha256').update(buffer).digest('hex') !== asset.hash) return null;
  return briefNamingContext(buffer.toString('utf8'), payloadContext(record));
}

async function previewFiling(asset: Asset, context: BriefNamingContext) {
  const folderId = await existingBriefFolder(asset.ownerDid, context);
  const [link] = folderId ? await db.select().from(assetFolders)
    .where(and(eq(assetFolders.assetId, asset.id), eq(assetFolders.folderId, folderId))) : [];
  return { moved: !folderId || asset.folderId !== folderId || !link, renamed: !asset.immutable };
}

function applyFiling(asset: Asset, context: BriefNamingContext, filename: string) {
  return db.transaction(async tx => {
    const [current] = await tx.select().from(assets).where(eq(assets.id, asset.id)).for('update');
    if (current?.filename !== 'warp-brief.txt' || current.status !== 'active'
      || current.ownerDid !== asset.ownerDid || current.hash !== asset.hash) return { moved: false, renamed: false };
    const folderId = await getBriefFolder(asset.ownerDid, context, tx);
    const inserted = await tx.insert(assetFolders).values({ assetId: asset.id, folderId })
      .onConflictDoNothing().returning();
    const moved = current.folderId !== folderId || inserted.length > 0;
    if (moved || !current.immutable) {
      await tx.update(assets).set({
        folderId, ...(current.immutable ? {} : { filename }),
      }).where(eq(assets.id, asset.id));
    }
    return { moved, renamed: !current.immutable };
  });
}

/** Metadata only. Never rewrite bytes, manifests, CIDs, hashes or signed attestations. */
export async function backfillWarpBriefs(options: { dryRun?: boolean } = {}): Promise<BriefBackfillResult> {
  const dryRun = options.dryRun ?? true;
  const candidates = await db.select({ asset: assets, payload: attestations.payload, recordedAt: attestations.issuedAt })
    .from(assets).innerJoin(attestations, and(
      eq(attestations.contextId, assets.id), eq(attestations.subjectDid, assets.ownerDid),
      eq(attestations.type, 'warp.brief.recorded'),
    )).where(and(eq(assets.filename, 'warp-brief.txt'), eq(assets.status, 'active')));
  const result: BriefBackfillResult = {
    scanned: 0, moved: 0, renamed: 0, immutableRenameSkipped: 0, alreadyFiled: 0, unsorted: 0, invalid: 0,
  };
  const seen = new Set<string>();
  await forEachSequential(candidates, async ({ asset, payload, recordedAt }) => {
    if (seen.has(asset.id)) return;
    seen.add(asset.id);
    result.scanned++;
    const context = await namingForAsset(asset, payload);
    if (!context) {
      result.invalid++;
      return;
    }
    result.unsorted += Number(!briefProject(context).repo);
    result.immutableRenameSkipped += Number(Boolean(asset.immutable));
    const filename = briefFilename(asset.hash, asset.createdAt ?? recordedAt, context);
    const change = dryRun ? await previewFiling(asset, context) : await applyFiling(asset, context, filename);
    result.moved += Number(change.moved);
    result.renamed += Number(change.renamed);
    result.alreadyFiled += Number(!change.moved && !change.renamed);
  });
  return result;
}
