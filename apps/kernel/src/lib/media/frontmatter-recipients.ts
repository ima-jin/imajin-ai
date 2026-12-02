import matter from 'gray-matter';
import { readFile } from 'node:fs/promises';
import type { Asset } from '@/src/db';
import { applyGrants } from './apply-grants';
import { authorizeRecipients, normalizeRecipientEmail, RecipientValidationError, type GrantRecipient, type RecipientDeliveryOptions } from './grant-recipients';

export function contentWithRecipients(content: string, recipients: string[]): string {
  const parsed = matter(content);
  return matter.stringify(parsed.content, { ...parsed.data, recipients });
}

export function replaceClaimedRecipient(content: string, email: string, did: string): string {
  const recipients = recipientsFromContent(content, 'text/markdown');
  if (!recipients.includes(email)) return content;
  return contentWithRecipients(content, [...new Set(recipients.map(value => value === email ? did : value))]);
}

/** Only markdown has addressing. Emails live in the source header, never a grant. */
export function parseRecipients(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) throw new RecipientValidationError('recipients must be an array of at most 100 emails or DIDs');
  return [...new Set(value.map(entry => {
    if (typeof entry !== 'string') throw new RecipientValidationError('Each recipient must be an email or DID string');
    const normalized = entry.trim();
    if (normalized.startsWith('did:') && /^did:[a-z0-9]+:\S+$/.test(normalized)) return normalized;
    return normalizeRecipientEmail(normalized);
  }))];
}

export function recipientsFromContent(content: string, mimeType: string): string[] {
  if (mimeType !== 'text/markdown') return [];
  let data: Record<string, unknown>;
  try {
    data = matter(content).data;
  } catch {
    if (/^recipients\s*:/m.test(content)) throw new RecipientValidationError('Invalid recipients frontmatter');
    return [];
  }
  return parseRecipients(data.recipients);
}

export function recipientDiff(before: string[], after: string[]) {
  const entry = (value: string): GrantRecipient => value.startsWith('did:') ? value : { email: value };
  return {
    add: after.filter(value => !before.includes(value)).map(entry),
    remove: before.filter(value => !after.includes(value)).map(entry),
  };
}

export async function syncRecipients(asset: Asset, content: string, previousContent: string, baseUrl: string, contentLockHeld = false, options?: RecipientDeliveryOptions): Promise<Asset> {
  const before = recipientsFromContent(previousContent, asset.mimeType);
  const after = recipientsFromContent(content, asset.mimeType);
  const diff = recipientDiff(before, after);
  if (!diff.add.length && !diff.remove.length) return asset;
  const args = [asset.id, asset.ownerDid, diff.add, diff.remove, baseUrl, contentLockHeld] as const;
  const result = options ? await applyGrants(...args, options) : await applyGrants(...args);
  if (!result.ok) throw new Error(result.message);
  if (result.recipients) options?.onOutcome?.(result.recipients);
  return result.asset;
}

/** Read before writing, so removals remain recoverable when grant mutation fails. */
export async function syncRecipientsBeforeSave(asset: Asset, content: string, authorize?: () => Promise<void>, options?: RecipientDeliveryOptions): Promise<Asset> {
  if (asset.mimeType !== 'text/markdown') return asset;
  recipientsFromContent(content, asset.mimeType);
  const previous = await readFile(asset.storagePath, 'utf8');
  const diff = recipientDiff(recipientsFromContent(previous, asset.mimeType), recipientsFromContent(content, asset.mimeType));
  if (diff.add.length || diff.remove.length) await authorizeRecipients(authorize);
  return syncRecipients(asset, content, previous, process.env.NEXT_PUBLIC_BASE_URL || process.env.MEDIA_PUBLIC_URL || '', true, options);
}
