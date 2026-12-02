export type GrantRecipient = string | { email: string };

export interface RecipientDeliveryOptions {
  delivery?: 'link' | 'email';
  note?: string;
  onOutcome?: (outcome: RecipientOutcome) => void;
}
export interface RecipientInviteOutcome {
  email: string;
  url: string;
  code: string;
  emailSent: boolean;
  delivery: 'link' | 'email';
}
export interface RecipientOutcome {
  invited: RecipientInviteOutcome[];
  granted: string[];
  revoked: string[];
}

/** Strict input for the people-facing Access editor; legacy grant callers are unchanged. */
export function parseAccessRecipient(value: unknown): GrantRecipient {
  if (typeof value !== 'string') throw new RecipientValidationError('Enter a DID, connection, or email');
  const normalized = value.trim();
  if (/^did:[a-z0-9]+:\S+$/.test(normalized)) return normalized;
  return { email: normalizeRecipientEmail(normalized) };
}

export class RecipientValidationError extends Error {}
export class RecipientPermissionError extends Error {
  readonly code = 'recipient_permission';
  readonly status = 403;
  constructor() { super('Sharing permission is required to change recipients'); }
}

export async function authorizeRecipients(authorize?: () => Promise<void>): Promise<void> {
  try { await authorize?.(); } catch { throw new RecipientPermissionError(); }
}

export function normalizeRecipientEmail(value: unknown): string {
  if (typeof value !== 'string') throw new RecipientValidationError('Recipient email must be a string');
  const email = value.trim().toLowerCase();
  const [local, domain, extra] = email.split('@');
  const dot = domain?.lastIndexOf('.') ?? -1;
  if (email.length > 254 || !local || !domain || extra !== undefined
    || dot <= 0 || dot === domain.length - 1 || /\s/.test(email)) {
    throw new RecipientValidationError('Invalid recipient email');
  }
  return email;
}

/** Existing DID strings remain untouched; only the new email shape is validated. */
export function validateGrantRecipients(entries: GrantRecipient[]): GrantRecipient[] {
  if (entries.some(entry => typeof entry !== 'string') && entries.length > 100) {
    throw new RecipientValidationError('At most 100 recipients per change');
  }
  return entries.map(entry => typeof entry === 'string'
    ? entry
    : { email: normalizeRecipientEmail(entry.email) });
}

/** HTTP historically ignored non-string entries. Recognize email objects in addition. */
export function grantRecipientEntries(raw: unknown): GrantRecipient[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is GrantRecipient =>
    typeof entry === 'string' || (!!entry && typeof entry === 'object' && 'email' in entry));
}
