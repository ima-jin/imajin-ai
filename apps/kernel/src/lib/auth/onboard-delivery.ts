import { nanoid } from 'nanoid';
import { sendKernelEmail } from '@/src/lib/mail/send';
import { buildPublicUrlAbsolute } from '@imajin/config';
import { db, onboardTokens } from '@/src/db';
import { onboardEmail } from './onboard-email';

type DeliveryInput = Pick<typeof onboardTokens.$inferInsert,
  'email' | 'name' | 'redirectUrl' | 'context' | 'scopeDid' | 'inviteCode'> & {
  wantPolling?: boolean;
  onBehalfOf?: string;
  authUrl?: string;
  appDid?: string;
  ownerDid?: string;
};

/** The verification bearer never leaves kernel storage and email delivery. */
export async function deliverOnboardEmail(input: DeliveryInput): Promise<{
  success: boolean;
  pollHandle?: string;
  error?: unknown;
  audit?: 'pending' | 'chained';
  expiresInSeconds?: number;
}> {
  const token = nanoid(48);
  const pollHandle = input.wantPolling ? nanoid(24) : null;
  const expiresInSeconds = input.inviteCode ? 24 * 60 * 60 : 15 * 60;
  await db.insert(onboardTokens).values({
    id: `obt_${nanoid(16)}`,
    email: input.email,
    name: input.name ?? null,
    token,
    redirectUrl: input.redirectUrl ?? null,
    context: input.context ?? null,
    scopeDid: input.scopeDid ?? null,
    inviteCode: input.inviteCode ?? null,
    pollHandle,
    expiresAt: new Date(Date.now() + expiresInSeconds * 1000),
  });
  const verifyUrl = `${input.authUrl ?? buildPublicUrlAbsolute('auth')}/api/onboard/verify?token=${token}`;
  const contextText = input.context ? ` to ${input.context}` : '';
  const result = await sendKernelEmail({
    purpose: 'signin',
    appDid: input.appDid,
    ownerDid: input.ownerDid,
    to: input.email,
    sensitive: true,
    subject: `Verify your email${contextText} — Imajin`,
    html: onboardEmail({
      verifyUrl, context: input.context ?? undefined, name: input.name ?? undefined,
      onBehalfOf: input.onBehalfOf,
      invite: !!input.inviteCode,
    }),
  });
  return {
    success: result.success,
    ...(result.audit ? { audit: result.audit } : {}),
    expiresInSeconds,
    ...(!result.success ? { error: result.error } : {}),
    ...(pollHandle ? { pollHandle } : {}),
  };
}
