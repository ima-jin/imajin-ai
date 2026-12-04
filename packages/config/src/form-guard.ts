/** Browser-safe form admission primitives. Secrets and quota storage stay server-side. */
export const FORM_MIN_SUBMIT_MS = 2_000;
export const FORM_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export type FormVerdict = 'ok' | 'suspected_spam';
export interface FormEvidence { website?: unknown; formToken?: unknown }

const encoder = new TextEncoder();
async function signingKey(secret: string) {
  if (secret.length < 32) throw new Error('Form signing key unavailable');
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
export async function issueFormToken(scope: string, secret: string, now = Date.now()): Promise<string> {
  const payload = `1.${now}.${crypto.randomUUID()}`;
  const signature = await crypto.subtle.sign('HMAC', await signingKey(secret), encoder.encode(`${scope}:${payload}`));
  return `${payload}.${hex(signature)}`;
}

async function validToken(token: unknown, scope: string, secret: string, now: number): Promise<boolean> {
  if (typeof token !== 'string' || token.length > 200) return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== '1' || !/^\d{13}$/.test(parts[1])
    || !/^[0-9a-f-]{36}$/.test(parts[2]) || !/^[0-9a-f]{64}$/.test(parts[3])) return false;
  const signature = Uint8Array.from(parts[3].match(/../g)!, byte => Number.parseInt(byte, 16));
  const authentic = await crypto.subtle.verify('HMAC', await signingKey(secret), signature,
    encoder.encode(`${scope}:${parts.slice(0, 3).join('.')}`));
  const age = now - Number(parts[1]);
  return authentic && age >= FORM_MIN_SUBMIT_MS && age <= FORM_MAX_AGE_MS;
}

/** Always consume durable quota, even for a bad token/honeypot. Adapter errors fail closed. */
export async function verifyFormGuard(
  evidence: FormEvidence, options: {
    scope: string; secret: string; email?: string; now?: number;
    consumeBurst: (domain: string) => Promise<boolean>;
  },
): Promise<FormVerdict> {
  const tokenOk = await validToken(evidence.formToken, options.scope, options.secret, options.now ?? Date.now());
  const domain = options.email?.trim().toLowerCase().split('@').at(-1) || 'no-email';
  const burstOk = await options.consumeBurst(domain);
  return tokenOk && (evidence.website === undefined || evidence.website === '') && burstOk ? 'ok' : 'suspected_spam';
}

/** Pad both accepted and quarantined responses, not just the spam branch. */
export async function settleFormResponse(startedAt: number): Promise<void> {
  const jitter = crypto.getRandomValues(new Uint32Array(1))[0] % 251;
  const remaining = Math.max(0, 1000 + jitter - (Date.now() - startedAt));
  await new Promise(resolve => setTimeout(resolve, remaining));
}
