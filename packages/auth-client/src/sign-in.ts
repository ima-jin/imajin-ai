import { randomBytes, timingSafeEqual } from 'node:crypto';

export function matchesSignInState(state: string | null, cookie: string | undefined): boolean {
  return !!state && !!cookie && /^[a-f0-9]{64}$/.test(state) && /^[a-f0-9]{64}$/.test(cookie) &&
    cookie.length === state.length && timingSafeEqual(Buffer.from(state), Buffer.from(cookie));
}

/** Existing keypair-app protocol; identity comes only from the kernel exchange. */
export async function exchangeAppSignInCode(input: {
  authUrl: string;
  appDid: string;
  code: string;
  state: string;
  sign: (challenge: string) => string | Promise<string>;
  fetchImpl?: typeof fetch;
}) {
  const nonce = randomBytes(16).toString('hex');
  const timestamp = new Date().toISOString();
  const signature = await input.sign(`${input.appDid}:${input.code}:${nonce}:${timestamp}`);
  const response = await (input.fetchImpl ?? fetch)(`${input.authUrl.replace(/\/$/, '')}/auth/api/apps/token`, {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appDid: input.appDid, code: input.code, state: input.state, nonce, timestamp, signature }),
  });
  if (!response.ok) throw new Error('Authorization exchange failed');
  const body = await response.json();
  if (typeof body?.subjectDid !== 'string' || !body.subjectDid.startsWith('did:') ||
      typeof body.attestationId !== 'string' || !body.attestationId ||
      typeof body.token !== 'string' || !body.token) {
    throw new Error('Invalid authorization response');
  }
  return { subjectDid: body.subjectDid as string, attestationId: body.attestationId as string, token: body.token as string };
}
