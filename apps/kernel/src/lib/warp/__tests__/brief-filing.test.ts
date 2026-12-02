import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/src/db', async () => {
  const media = await import('@/src/db/schemas/media');
  const auth = await import('@/src/db/schemas/auth');
  return {
    ...media, ...auth,
    db: new Proxy({}, {
      get: (_target, key) => {
        const value = (holder.db as Record<string | symbol, unknown>)[key];
        return typeof value === 'function' ? value.bind(holder.db) : value;
      },
    }),
  };
});
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: async () => 'did:imajin:node' }));

import { assets, folders, assetFolders } from '@/src/db/schemas/media';
import { attestations } from '@/src/db/schemas/auth';
import { getOrCreateSystemFolder, type FolderExecutor } from '@/src/lib/media/folders';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { briefFilename, briefNamingContext, briefProject, getBriefFolder } from '../brief-filing';
import { backfillWarpBriefs } from '../brief-backfill';

const date = new Date('2026-12-02T23:59:59.000Z');
const hash = 'abcdef12'.repeat(8);
const owner = 'did:imajin:human';
const org = 'did:imajin:org';
const client = new PGlite();
const database = drizzle(client);
let directory: string;
let sequence = 0;
const executor = database as unknown as FolderExecutor;

function tableSql(table: PgTable) {
  const config = getTableConfig(table);
  const columns = config.columns.map(column => {
    let defaultSql = '';
    if (['created_at', 'updated_at', 'issued_at'].includes(column.name)) defaultSql = ' DEFAULT now()';
    else if (typeof column.default === 'string') defaultSql = ` DEFAULT '${column.default}'`;
    else if (typeof column.default === 'boolean' || typeof column.default === 'number') defaultSql = ` DEFAULT ${column.default}`;
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${defaultSql}`;
  });
  if (table === assetFolders) columns.push('PRIMARY KEY (asset_id, folder_id)');
  return `CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(',')})`;
}

beforeAll(async () => {
  await client.waitReady;
  await client.exec('CREATE SCHEMA auth; CREATE SCHEMA media;');
  for (const table of [assets, folders, assetFolders, attestations]) await client.exec(tableSql(table));
  holder.db = database;
  directory = await mkdtemp(join(tmpdir(), 'brief-filing-'));
}, 30_000);
beforeEach(async () => {
  // Isolated test database only, never the configured application database.
  await client.exec('TRUNCATE media.asset_folders, media.assets, media.folders, auth.attestations');
  vi.stubEnv('AUTH_PRIVATE_KEY', randomBytes(32).toString('hex'));
});
afterAll(async () => {
  await client.close();
  vi.unstubAllEnvs();
});

describe('brief filenames', () => {
  it.each([
    [{ title: 'ima-jin/imajin-ai #3440 — filing', runId: '12345678-more' }, 'warp-brief-imajin-ai-3440-2026-12-02-12345678.txt'],
    [{ title: 'imajin-ai #3440' }, 'warp-brief-imajin-ai-3440-2026-12-02-abcdef12.txt'],
    [{ title: 'ima-jin/imajin-ai' }, 'warp-brief-imajin-ai-2026-12-02-abcdef12.txt'],
    [{ title: '#3440 — filing' }, 'warp-brief-3440-2026-12-02-abcdef12.txt'],
    [{}, 'warp-brief-2026-12-02-abcdef12.txt'],
    [{ title: 'Dispatch' }, 'warp-brief-2026-12-02-abcdef12.txt'],
    [{ title: '../unsafe #3440', runId: '../bad' }, 'warp-brief-2026-12-02-abcdef12.txt'],
    [{ title: 'https://github.com/ima-jin/IMAJIN-AI/issues/3440' }, 'warp-brief-imajin-ai-3440-2026-12-02-abcdef12.txt'],
  ])('constructs %j without inventing missing fields', (context, expected) => {
    expect(briefFilename(hash, date, context)).toBe(expected);
  });

  it('uses the original heading or explicit issue when no dispatch title exists', () => {
    expect(briefProject(briefNamingContext('<!-- template -->\n# imajin-ai #3440 — filing\ntext'))).toEqual({ repo: 'imajin-ai', issue: '3440' });
    expect(briefProject(briefNamingContext('Issue: https://github.com/ima-jin/imajin-ai/issues/3440.'))).toEqual({ repo: 'imajin-ai', issue: '3440' });
    expect(briefNamingContext('# other #1', { title: 'imajin-ai #3440' })).toEqual({ title: 'imajin-ai #3440' });
    expect(briefNamingContext('unlabelled text')).toEqual({ title: undefined });
    expect(briefNamingContext('# imajin-ai #3440', { title: 'Organize stored briefs' })).toEqual({ title: 'imajin-ai #3440' });
    expect(briefNamingContext('# Task\nIssue: https://github.com/ima-jin/imajin-ai/issues/3440', { title: 'Dispatch' }))
      .toEqual({ title: 'https://github.com/ima-jin/imajin-ai/issues/3440' });
  });
});

describe('existing media folders', () => {
  it('concurrently creates exactly three folders, reuses each level and isolates effective owners', async () => {
    const context = { title: 'imajin-ai #3440' };
    const ids = await Promise.all(Array.from({ length: 12 }, () => getBriefFolder(owner, context, executor)));
    expect(new Set(ids).size).toBe(1);
    expect(await getBriefFolder(owner, context, executor)).toBe(ids[0]);
    const rows = await database.select().from(folders);
    expect(rows).toHaveLength(3);
    const root = rows.find(row => row.name === '.briefs')!;
    const project = rows.find(row => row.name === 'project')!;
    expect(root).toMatchObject({ ownerDid: owner, parentId: null, isSystem: true });
    expect(project.parentId).toBe(root.id);
    expect(rows.find(row => row.id === ids[0])?.parentId).toBe(project.id);
    expect(await getBriefFolder(org, context, executor)).not.toBe(ids[0]);
    expect(await database.select().from(folders)).toHaveLength(6);
  });

  it('does not reuse a same-named folder under another parent or an ordinary user folder', async () => {
    await database.insert(folders).values({ id: 'user', ownerDid: owner, name: '.briefs', isSystem: false });
    const one = await getOrCreateSystemFolder(owner, 'one', '', { tx: executor });
    const two = await getOrCreateSystemFolder(owner, 'two', '', { tx: executor });
    const a = await getOrCreateSystemFolder(owner, 'project', '', { parentId: one, tx: executor });
    const b = await getOrCreateSystemFolder(owner, 'project', '', { parentId: two, tx: executor });
    expect(a).not.toBe(b);
    await getBriefFolder(owner, {}, executor);
    expect((await database.select().from(folders)).find(row => row.name === '_unsorted')).toBeDefined();
  });

  it('reuses existing system folders with legacy random ids and refuses cross-owner/missing parents', async () => {
    await database.insert(folders).values({ id: 'legacy', ownerDid: owner, name: '.briefs', isSystem: true });
    expect(await getOrCreateSystemFolder(owner, '.briefs', '', { tx: executor })).toBe('legacy');
    await expect(getOrCreateSystemFolder(org, 'project', '', { parentId: 'legacy', tx: executor })).rejects.toThrow('Parent folder');
    await expect(getOrCreateSystemFolder(owner, 'project', '', { parentId: 'missing', tx: executor })).rejects.toThrow('Parent folder');
  });
});

async function seedBrief(options: {
  text?: string; ownerDid?: string; immutable?: boolean; title?: string; status?: string; recorded?: boolean;
} = {}) {
  const id = `asset_${++sequence}`;
  const text = options.text ?? '# imajin-ai #3440 — filing\nExact bytes 今人\r\n ';
  const buffer = Buffer.from(text);
  const digest = createHash('sha256').update(buffer).digest('hex');
  const path = join(directory, `${id}.txt`);
  await writeFile(path, buffer);
  const [asset] = await database.insert(assets).values({
    id, ownerDid: options.ownerDid ?? owner, filename: 'warp-brief.txt', mimeType: 'text/plain',
    size: buffer.byteLength, storagePath: path, hash: digest, cid: `original-cid-${id}`,
    immutable: options.immutable ?? true, fairManifest: { access: { type: 'private' }, signature: 'original-signed-manifest' },
    createdAt: date, status: options.status ?? 'active',
  }).returning();
  const audit = await prepareMechanicalAttestation({
    subjectDid: asset.ownerDid, type: 'warp.brief.recorded', contextId: id, contextType: 'warp.brief',
    payload: { hash: digest, assetId: id, storage: 'full-text', browserTesting: null, ...(options.title ? { title: options.title } : {}) },
  });
  if (options.recorded !== false) await database.insert(attestations).values(audit);
  return { asset, buffer, audit };
}

describe('legacy brief backfill', () => {
  it('dry-runs 22 briefs without writes, then files every one and preserves signed bytes/CIDs/access', async () => {
    const fixtures = [];
    for (let index = 0; index < 22; index++) fixtures.push(await seedBrief({ ownerDid: index % 2 ? owner : org }));
    const before = await database.select().from(assets).orderBy(assets.id);
    const signed = await database.select().from(attestations);
    expect(await backfillWarpBriefs()).toEqual({
      scanned: 22, moved: 22, renamed: 0, immutableRenameSkipped: 22, alreadyFiled: 0, unsorted: 0, invalid: 0,
    });
    expect(await database.select().from(assets).orderBy(assets.id)).toEqual(before);
    expect(await database.select().from(folders)).toEqual([]);
    expect(await database.select().from(assetFolders)).toEqual([]);
    expect(await backfillWarpBriefs({ dryRun: false })).toMatchObject({ moved: 22, renamed: 0, immutableRenameSkipped: 22 });
    const after = await database.select().from(assets).orderBy(assets.id);
    expect(after.every(asset => asset.folderId !== null)).toBe(true);
    expect(after.map(({ folderId: _folderId, ...asset }) => asset)).toEqual(before.map(({ folderId: _folderId, ...asset }) => asset));
    expect(await database.select().from(attestations)).toEqual(signed);
    for (const fixture of fixtures) expect(await readFile(fixture.asset.storagePath)).toEqual(fixture.buffer);
    expect(await backfillWarpBriefs({ dryRun: false })).toMatchObject({ moved: 0, renamed: 0, alreadyFiled: 22 });
    expect(await backfillWarpBriefs({ dryRun: true })).toMatchObject({ moved: 0, alreadyFiled: 22 });
    expect(await database.select().from(folders)).toHaveLength(6);
    expect(await database.select().from(assetFolders)).toHaveLength(22);
  });

  it('renames only mutable assets, uses payload title before content, and puts unknown repos in _unsorted', async () => {
    const known = await seedBrief({ immutable: false, title: 'ima-jin/website #12' });
    const unknown = await seedBrief({ text: 'No project supplied.' });
    expect(await backfillWarpBriefs({ dryRun: true })).toMatchObject({ moved: 2, renamed: 1, unsorted: 1 });
    expect(await backfillWarpBriefs({ dryRun: false })).toMatchObject({ moved: 2, renamed: 1, unsorted: 1 });
    const [renamed] = await database.select().from(assets).where(eq(assets.id, known.asset.id));
    expect(renamed.filename).toBe(`warp-brief-website-12-2026-12-02-${known.asset.hash.slice(0, 8)}.txt`);
    const [filed] = await database.select().from(assets).where(eq(assets.id, unknown.asset.id));
    const [folder] = await database.select().from(folders).where(eq(folders.id, filed.folderId!));
    expect(folder.name).toBe('_unsorted');
    expect(await backfillWarpBriefs({ dryRun: false })).toMatchObject({ scanned: 1, moved: 0, renamed: 0 });
  });

  it('refuses changed bytes, mismatched attestations, unrelated and inactive assets', async () => {
    const corrupt = await seedBrief();
    await writeFile(corrupt.asset.storagePath, 'tampered');
    const mismatch = await seedBrief();
    await database.update(attestations).set({ payload: { ...mismatch.audit.payload, hash: 'wrong' } }).where(eq(attestations.id, mismatch.audit.id));
    await seedBrief({ recorded: false });
    await seedBrief({ status: 'deleted' });
    expect(await backfillWarpBriefs({ dryRun: false })).toMatchObject({ scanned: 2, moved: 0, invalid: 2 });
    expect(await database.select().from(folders)).toHaveLength(0);
  });
});
