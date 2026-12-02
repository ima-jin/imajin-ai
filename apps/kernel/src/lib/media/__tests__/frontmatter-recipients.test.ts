import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@/src/db';

vi.mock('../apply-grants', () => ({ applyGrants: vi.fn() }));
vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }));
import { applyGrants } from '../apply-grants';
import { readFile } from 'node:fs/promises';
import { parseRecipients, recipientsFromContent, recipientDiff, syncRecipients, syncRecipientsBeforeSave } from '../frontmatter-recipients';
import { composeArticleFile, parseFrontmatter } from '../frontmatter';
import { grantRecipientEntries, normalizeRecipientEmail, validateGrantRecipients } from '../grant-recipients';

const asset = { id: 'asset_letter', ownerDid: 'did:imajin:org', mimeType: 'text/markdown', storagePath: '/letter.md' } as Asset;
const md = (recipients: unknown) => `---\ntitle: Letter\nrecipients: ${JSON.stringify(recipients)}\n---\nPrivate body`;
beforeEach(() => vi.resetAllMocks());

describe('frontmatter recipients', () => {
  it('normalizes, deduplicates and diffs emails and DIDs', () => {
    const before = parseRecipients([' OLD@Example.org ', 'did:imajin:keep']);
    const after = recipientsFromContent(md(['new@example.org', 'did:imajin:keep', 'NEW@example.org']), 'text/markdown');
    expect(recipientDiff(before, after)).toEqual({ add: [{ email: 'new@example.org' }], remove: [{ email: 'old@example.org' }] });
  });
  it('checks share permission before changing addresses, but not for a body-only edit', async () => {
    const authorize = vi.fn().mockRejectedValue(new Error('Missing media:share'));
    vi.mocked(readFile).mockResolvedValue(md(['old@example.org']));
    await expect(syncRecipientsBeforeSave(asset, md(['new@example.org']), authorize)).rejects.toThrow('Sharing permission');
    expect(applyGrants).not.toHaveBeenCalled();
    authorize.mockClear();
    await syncRecipientsBeforeSave(asset, md(['old@example.org']) + '\nbody edit', authorize);
    expect(authorize).not.toHaveBeenCalled();
  });
  it.each([null, 'person@example.org', [1], [{}], ['not-an-email'], ['did:bad'], Array(101).fill('a@example.org')])(
    'rejects invalid addressing %j', value => expect(() => parseRecipients(value)).toThrow(),
  );
  it('rejects malformed addressing YAML but preserves permissive plain-note parsing', () => {
    expect(() => recipientsFromContent('---\nrecipients: [\n---', 'text/markdown')).toThrow();
    expect(recipientsFromContent('---\nother: [\n---', 'text/markdown')).toEqual([]);
  });
  it('does not address binary assets or ordinary notes', async () => {
    expect(recipientsFromContent(md(['p@example.org']), 'audio/mpeg')).toEqual([]);
    expect(recipientsFromContent('# note', 'text/markdown')).toEqual([]);
    expect(parseRecipients(undefined)).toEqual([]);
    expect(await syncRecipientsBeforeSave({ ...asset, mimeType: 'text/plain' }, md(['p@example.org']))).toEqual({ ...asset, mimeType: 'text/plain' });
    expect(readFile).not.toHaveBeenCalled();
  });
  it('calls the API service with the same add/remove shapes and effective owner', async () => {
    const updated = { ...asset, fairManifest: { access: { type: 'trust-graph' } } } as Asset;
    vi.mocked(applyGrants).mockResolvedValue({ ok: true, asset: updated });
    expect(await syncRecipients(asset, md(['new@example.org']), md(['old@example.org']), 'https://node.example')).toBe(updated);
    expect(applyGrants).toHaveBeenCalledWith(asset.id, asset.ownerDid, [{ email: 'new@example.org' }], [{ email: 'old@example.org' }], 'https://node.example', false);
  });
  it('revokes when recipients or the whole header are removed', async () => {
    vi.mocked(applyGrants).mockResolvedValue({ ok: true, asset });
    await syncRecipients(asset, 'plain letter', md(['did:imajin:old']), '');
    expect(applyGrants).toHaveBeenCalledWith(asset.id, asset.ownerDid, [], ['did:imajin:old'], '', false);
  });
  it('does nothing for semantically unchanged addressing', async () => {
    expect(await syncRecipients(asset, md(['A@example.org']), md(['a@example.org']), '')).toBe(asset);
    expect(applyGrants).not.toHaveBeenCalled();
  });
  it('fails the save if grants cannot be applied', async () => {
    vi.mocked(readFile).mockResolvedValue(md(['old@example.org']));
    vi.mocked(applyGrants).mockResolvedValue({ ok: false, status: 503, message: 'unavailable' });
    await expect(syncRecipientsBeforeSave(asset, md(['new@example.org']))).rejects.toThrow('unavailable');
  });
  it('round-trips addressing in structured article edits without projecting it into article metadata', () => {
    const block = { slug: 'letter', title: 'Letter', status: 'DRAFT' as const, date: '2026-12-02' };
    const content = composeArticleFile(block, '# private', ['person@example.org', 'did:imajin:friend']);
    expect(parseFrontmatter(content).data.recipients).toEqual(['person@example.org', 'did:imajin:friend']);
    expect(parseFrontmatter(content).body).toContain('# private');
  });
});

describe('email grant input', () => {
  it('preserves legacy strings and ignores legacy unsupported entries', () => {
    expect(grantRecipientEntries(['did:imajin:old', 1, null, { other: true }, { email: 'p@example.org' }]))
      .toEqual(['did:imajin:old', { email: 'p@example.org' }]);
    expect(grantRecipientEntries(null)).toEqual([]);
    expect(validateGrantRecipients([' legacy ', { email: ' P@Example.org ' }])).toEqual([' legacy ', { email: 'p@example.org' }]);
  });
  it.each([undefined, '', 'a@b', '@example.org', 'a@@example.org', 'a@.org', 'a@example.', 'a b@example.org', `${'a'.repeat(250)}@example.org`])('rejects invalid email %j', value => {
    expect(() => normalizeRecipientEmail(value)).toThrow();
  });
  it('bounds new email batches', () => {
    expect(() => validateGrantRecipients(Array(101).fill({ email: 'a@example.org' }))).toThrow();
  });
});
