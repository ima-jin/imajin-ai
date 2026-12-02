/**
 * Shared folder helpers for media assets.
 *
 * Extracted from create-asset.ts so scope-manifest publishers can folder-assign
 * their assets (e.g. into `.grants`) without duplicating the get-or-create logic.
 */
import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { createLogger } from '@imajin/logger';
import { db, folders, assetFolders } from '@/src/db';

const log = createLogger('kernel');

export type FolderExecutor = Pick<typeof db, 'select' | 'insert'>;

/** Resolve (get-or-create, race-safe) a system folder id for the given name. */
export async function getOrCreateSystemFolder(
  ownerDid: string,
  name: string,
  icon: string,
  options: { parentId?: string; tx?: FolderExecutor } = {},
): Promise<string> {
  const executor = options.tx ?? db;
  const parentId = options.parentId ?? null;
  if (parentId) {
    const [parent] = await executor.select({ id: folders.id }).from(folders)
      .where(and(eq(folders.id, parentId), eq(folders.ownerDid, ownerDid))).limit(1);
    if (!parent) throw new Error('Parent folder not found for owner');
  }
  const condition = and(
    eq(folders.ownerDid, ownerDid), eq(folders.name, name), eq(folders.isSystem, true),
    parentId === null ? isNull(folders.parentId) : eq(folders.parentId, parentId),
  );
  const [existing] = await executor
    .select()
    .from(folders)
    .where(condition)
    .limit(1);
  if (existing) return existing.id;

  // The existing primary key supplies uniqueness without a second folder rail.
  // Include parent and owner so identical labels in different trees stay distinct.
  const digest = createHash('sha256').update(JSON.stringify([ownerDid, parentId, name])).digest('hex');
  const folderId = `folder_system_${digest}`;
  const [inserted] = await executor
    .insert(folders)
    .values({ id: folderId, ownerDid, name, parentId, icon, isSystem: true })
    .onConflictDoNothing()
    .returning();
  if (inserted) return folderId;

  // Lost the insert race — re-read.
  const [retry] = await executor
    .select()
    .from(folders)
    .where(and(eq(folders.ownerDid, ownerDid), eq(folders.name, name), eq(folders.isSystem, true)))
    .limit(1);
  if (!retry) throw new Error('System folder unavailable after insert conflict');
  return retry.id;
}

/**
 * Add an asset to the `.grants` system folder (get-or-create, non-fatal).
 *
 * All scope-manifest assets (MCP, GitHub, …) are routed here so they live in a
 * dedicated folder rather than polluting the asset root (#1394).
 */
export async function addAssetToGrantsFolder(ownerDid: string, assetId: string): Promise<void> {
  try {
    const folderId = await getOrCreateSystemFolder(ownerDid, '.grants', '🔑');
    await db.insert(assetFolders).values({ assetId, folderId }).onConflictDoNothing();
  } catch (err) {
    // Non-fatal: folder assignment failure must never break the publish path.
    log.error({ err: String(err), assetId }, '.grants folder assignment failed (non-fatal)');
  }
}
