import { randomUUID } from 'node:crypto';
import { sendEmail, type SendEmailOptions } from '@imajin/email';
import { eq } from 'drizzle-orm';
import { createLogger } from '@imajin/logger';
import { db, mailAuditOutbox } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { chainMailAudit } from './audit';
import { getNodeDid } from '@/src/lib/kernel/node-identity';
import { resolveMailSenderContext, type SenderResolution } from './resolver';
import { validateReplyTo } from './validation';
import type { MailPurpose } from './types';

export interface KernelEmailOptions extends SendEmailOptions {
  purpose: MailPurpose;
  ownerDid?: string;
  appDid?: string;
  /** Opaque non-secret record identifier; never an address, URL, token, or message text. */
  messageRef?: string;
}

const log = createLogger('kernel');
type KernelEmailResult = Awaited<ReturnType<typeof sendEmail>> & { audit?: 'pending' | 'chained' };

/** Provider delivery and DB/relay writes cannot share an atomic transaction. */
export async function sendKernelEmail(options: KernelEmailOptions): Promise<KernelEmailResult> {
  const { purpose, ownerDid, appDid, messageRef } = options;
  const ref = messageRef ?? `mail_${randomUUID()}`;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(ref)) return { success: false, error: 'invalid_mail_message_ref' };
  let row: Awaited<ReturnType<typeof prepareMechanicalAttestation>>;
  let sender: SenderResolution;
  try {
    if (options.replyTo !== undefined) validateReplyTo(options.replyTo);
    const resolved = await resolveMailSenderContext({ purpose, ownerDid, appDid });
    const owner = resolved.ownerDid;
    sender = resolved.sender;
    const nodeDid = await getNodeDid();
    if (!nodeDid) throw new Error('Missing node DID');
    row = await prepareMechanicalAttestation({
      type: 'mail.sent',
      subjectDid: appDid || owner || nodeDid,
      contextId: ref,
      contextType: 'mail',
      payload: { purpose, onBehalfOfDid: appDid || owner || nodeDid, messageRef: ref, sentByNodeDid: nodeDid, from: sender.from },
    });
    // Fail closed before transport unless a redaction-safe signed intent is durable.
    await db.insert(mailAuditOutbox).values({ id: row.id, attestation: row });
  } catch {
    return { success: false, error: 'mail_signing_or_sender_unavailable' };
  }
  const replyTo = options.replyTo ?? sender.replyTo;
  const result = await sendEmail({
    to: options.to, subject: options.subject, html: options.html,
    ...(options.text !== undefined ? { text: options.text } : {}),
    ...(options.unsubscribeUrl !== undefined ? { unsubscribeUrl: options.unsubscribeUrl } : {}),
    ...(options.sensitive !== undefined ? { sensitive: options.sensitive } : {}),
    from: sender.from, ...(replyTo ? { replyTo } : {}),
  });
  if (!result.success) return result;
  try {
    await db.update(mailAuditOutbox).set({ deliveredAt: new Date() }).where(eq(mailAuditOutbox.id, row.id));
    const chained = await chainMailAudit(row.id);
    return { ...result, audit: chained ? 'chained' : 'pending' };
  } catch {
    log.warn({ event: 'mail.audit.pending', auditId: row.id }, 'Delivered mail remains unaudited; never retry delivery');
    return { ...result, audit: 'pending' };
  }
}
