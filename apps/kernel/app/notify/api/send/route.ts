import { NextRequest, NextResponse } from 'next/server';
import { corsHeaders, corsOptions } from '@imajin/config';
import { nanoid } from 'nanoid';
import { withLogger } from '@imajin/logger';
import { db, notifications, preferences, identities, profiles, credentials } from '@/src/db';
import { eq, and } from 'drizzle-orm';
import { getTemplate } from '@/src/lib/notify/template-store';
import type { NotifyTemplate } from '@/src/lib/notify/templates';
import { buildNotificationFrame, pushNotificationToDid } from '@/src/lib/notify/ws-push';
import { sendKernelEmail } from '@/src/lib/mail/send';
import { mailDeliveryFailure, type MailDeliverySafety } from '@/src/lib/kernel/mail-delivery-error';
import { notificationMailPurpose } from '@/src/lib/notify/mail-purpose';
import { resolvePaymentMailSender } from '@/src/lib/notify/payment-mail-sender';
import {
  OPERATOR_APPROVAL_REQUESTED_SCOPE,
  getOperatorDid,
  validateApprovalRequestedPayload,
} from '@/src/lib/notify/operator-approvals';
import { recordApprovalRequested } from '@/src/lib/notify/operator-approvals-service';
import { resolveApprovalAddressee } from '@/src/lib/notify/approval-addressing';
import { authenticateNotifySender, type NotifySender } from '@/src/lib/notify/service-auth';
import { pushWebNotificationToOperator } from '@/src/lib/notify/web-push';
import { CONNECTION_REQUEST_SCOPE, deliverConnectionRequestEmail, sanitizeConnectionRequestData } from '@/src/lib/notify/connection-request-email';

export function OPTIONS(request: NextRequest) {
  return corsOptions(request);
}

/** A signed reset may address its exact principal, never an arbitrary generic approval recipient. */
async function validResetRecipient(
  data: Record<string, unknown>, to: string,
  validation: ReturnType<typeof validateApprovalRequestedPayload>,
): Promise<boolean | null> {
  if (validation.source !== 'session-reset' || validation.kind !== 'session-reset:once') return null;
  const { validSessionResetRequest } = await import('@/src/lib/notify/session-reset-approval');
  const { verifyApprovalRequestSignature } = await import('@/src/lib/notify/operator-approval-bridge');
  const fields = {
    proposalId: data.proposalId as string, source: validation.source, kind: validation.kind,
    summary: data.summary as string, keysTouched: data.keysTouched as string[],
    detail: validation.detail ?? null, contentHash: validation.contentHash ?? null,
    operatorDid: to, signerDid: resolveSignerDid(data),
  };
  return validSessionResetRequest(fields) && to.startsWith('did:')
    && await verifyApprovalRequestSignature(data, fields.contentHash!);
}

/**
 * Resolve the email address for a notification recipient.
 * Checks the request payload, then the profile table, then the identity
 * table, then `auth.credentials` (#1854) — the table the claimable-stub and
 * invite-create paths (#1834/#1849) treat as the source of truth, and which
 * now has normalized rows for every onboarded identity (#1861). A recipient
 * whose only email record lives there — e.g. someone who claimed their
 * identity via an invite rather than Stripe/onboard — was previously
 * invisible to this resolver even though invite-create already trusted it.
 *
 * Cognitive complexity: 4 (≤ 15)
 */
async function resolveRecipientEmail(
  to: string,
  data: Record<string, unknown>,
): Promise<string | undefined> {
  const payloadEmail = (data as Record<string, unknown>).email as string | undefined;
  if (payloadEmail) return payloadEmail;
  if (!to.startsWith('did:')) return undefined;

  const [profile] = await db
    .select({ contactEmail: profiles.contactEmail })
    .from(profiles)
    .where(eq(profiles.did, to))
    .limit(1);
  if (profile?.contactEmail) return profile.contactEmail;

  const [identity] = await db
    .select({ contactEmail: identities.contactEmail })
    .from(identities)
    .where(eq(identities.id, to))
    .limit(1);
  if (identity?.contactEmail) return identity.contactEmail;

  const [credential] = await db
    .select({ value: credentials.value })
    .from(credentials)
    .where(and(eq(credentials.type, 'email'), eq(credentials.did, to)))
    .limit(1);
  return credential?.value ?? undefined;
}

/**
 * Outcome of attempting to resolve + deliver the email leg of a
 * notification (#1854). Kept distinct from the boolean `sent` the response
 * uses so a caller can tell "we never even found an address" apart from
 * "we found one but the provider rejected it" — both used to collapse into
 * the same unconditional `sent: true`.
 */
interface EmailDeliveryResult extends MailDeliverySafety {
  /** True once the email was actually handed off to the provider successfully. */
  delivered: boolean;
  /** True when a recipient email address could be resolved at all. */
  emailResolved: boolean;
  /** Safe, caller-facing reason when `delivered` is false. */
  error?: string;
}

/**
 * Resolve recipient email and send the email notification, reporting the
 * real outcome (#1854) rather than a bare boolean — Postal (and other
 * providers) return `{ success: false }` rather than throwing on most
 * failures, mirroring the `deliverInviteEmail` fix from #1847.
 *
 * Cognitive complexity: 4 (≤ 15)
 */
async function resolveAndSendEmail(
  to: string,
  data: Record<string, unknown>,
  template: import('@/src/lib/notify/templates').NotifyTemplate,
  log: { error: (obj: Record<string, unknown>, msg: string) => void },
  context: { notifId: string; sender: NotifySender; scope: string },
  verifiedEmail?: string,
): Promise<EmailDeliveryResult> {
  const { notifId, sender, scope } = context;
  const recipientEmail = verifiedEmail ?? await resolveRecipientEmail(to, data);
  if (!recipientEmail) {
    return { delivered: false, emailResolved: false, error: 'No email address found for recipient' };
  }
  try {
    const result = await sendKernelEmail({
      ...sender,
      purpose: notificationMailPurpose(scope),
      messageRef: notifId,
      to: recipientEmail,
      subject: template.email!.subject(data as Record<string, any>),
      html: template.email!.html(data as Record<string, any>),
    });
    if (!result.success) {
      log.error({ err: result.error, id: notifId }, 'Email send failed for notification');
      return {
        delivered: false, emailResolved: true, ...mailDeliveryFailure(result.error, 'Email delivery failed'),
        ...connectionDeliverySafety(scope, result.error),
      };
    }
    return { delivered: true, emailResolved: true };
  } catch (err) {
    log.error({ err: String(err), id: notifId }, 'Email send failed for notification');
    return {
      delivered: false, emailResolved: true, error: 'Email delivery failed',
      ...connectionDeliverySafety(scope, err),
    };
  }
}

/** Only explicit pre-transport failures prove that retry cannot duplicate mail. */
function connectionDeliverySafety(scope: string, error: unknown): MailDeliverySafety {
  if (scope !== CONNECTION_REQUEST_SCOPE) return {};
  const beforeTransport = [
    'invalid_mail_message_ref', 'mail_signing_or_sender_unavailable', 'mail_not_configured',
    'SMTP not fully configured', 'POSTAL_API_URL not configured', 'POSTAL_API_KEY not configured',
    'SENDGRID_API_KEY not set',
  ];
  return typeof error === 'string' && beforeTransport.includes(error)
    ? {} : { retryable: false, deliveredMayHaveOccurred: true };
}

/** Normalized fields {@link rejectInvalidOperatorApprovalRequest} hands back on success (#2152). */
interface OperatorApprovalNormalized {
  source: string;
  kind: string;
  detail: Record<string, unknown> | null;
  contentHash: string | null;
}

const MAX_SIGNER_DID_LENGTH = 200;

/**
 * Extracts the requesting agent's DID from an `operator.approval.requested`
 * payload's optional `signerDid` field (#2337) — the source adapter's own
 * signing identity (e.g. `ima-jin/openclaw-imajin-plugin`'s
 * `KernelApprovalRequestedPayload.signerDid`), captured so
 * `decideOperatorApproval` can later address `operator.approval.decided`
 * back to it, not just the operator. Absent or malformed input degrades to
 * `null` (operator-only delivery, today's behavior) rather than rejecting
 * the request — `signerDid` is delivery metadata, never something the /jin
 * card renders or that a source is required to get exactly right.
 */
function resolveSignerDid(data: Record<string, unknown>): string | null {
  const raw = data.signerDid;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_SIGNER_DID_LENGTH ? trimmed : null;
}

/**
 * Guard for the `operator.approval.requested` scope (#2059, generalized
 * #2152): validates the payload (open source/kind vocabulary, bounded
 * detail, hash-covers-detail invariant) and confirms the recipient is the
 * configured operator DID. Returns the 400 response to return immediately,
 * or the normalized source/kind/detail/contentHash when the request may
 * proceed (`normalized` is null for any other scope). Extracted out of
 * POST so its cognitive complexity stays under the SonarCloud threshold
 * (S3776) — no behavior change beyond the #2152 vocabulary widening.
 */
async function rejectInvalidOperatorApprovalRequest(
  scope: string,
  data: Record<string, unknown>,
  to: string,
  cors: Record<string, string>,
): Promise<{ response: NextResponse; normalized?: never } | { response: null; normalized: OperatorApprovalNormalized | null }> {
  if (scope !== OPERATOR_APPROVAL_REQUESTED_SCOPE) return { response: null, normalized: null };

  const validation = validateApprovalRequestedPayload(data);
  if (!validation.ok) {
    return { response: NextResponse.json({ error: validation.error }, { status: 400, headers: cors }) };
  }

  const operatorDid = await getOperatorDid();
  const resetRecipient = await validResetRecipient(data, to, validation);
  if (resetRecipient === false || (resetRecipient === null && (!operatorDid || to !== operatorDid))) {
    return {
      response: NextResponse.json(
        { error: 'operator.approval.requested must be addressed to the configured operator DID' },
        { status: 400, headers: cors },
      ),
    };
  }

  return {
    response: null,
    normalized: {
      source: validation.source as string,
      kind: validation.kind as string,
      detail: validation.detail ?? null,
      contentHash: validation.contentHash ?? null,
    },
  };
}

/**
 * Who the notification itself is delivered to (#2723). Every ordinary scope
 * goes to `to`. An `operator.approval.requested` for a connector proposal
 * (kind `<connector>:append|mutate|write` carrying `detail.ownerDid`) goes to
 * that owner — the same addressee `recordApprovalRequested` stores — so the
 * persisted notification, the WS push and the email all reach the owner and
 * the node operator (the webhook's `to`) gets nothing.
 */
function notificationRecipient(to: string, normalized: OperatorApprovalNormalized | null): string {
  return normalized ? resolveApprovalAddressee(normalized, to) : to;
}

/**
 * Build the /notify/api/send response body (#1854): honest about whether
 * the email leg actually delivered, kept out of POST's own control flow so
 * the handler's complexity stays where it was before this fix.
 */
interface NotificationSendResponse extends MailDeliverySafety {
  id: string;
  sent: boolean;
  emailResolved?: boolean;
  error?: string;
}

function buildResponseBody(
  id: string,
  emailResult: EmailDeliveryResult | null,
): NotificationSendResponse {
  if (!emailResult) return { id, sent: true };
  const { delivered, emailResolved, ...failure } = emailResult;
  return { id, sent: delivered, emailResolved, ...failure };
}

/**
 * Resolve urgency/title/body from the request payload, falling back to the
 * scope's template (or the bare scope, for title). Extracted from POST
 * (#2119) so the value-fallback chains don't add to its complexity.
 */
function resolveNotificationUrgency(
  body: { urgency?: string },
  template: NotifyTemplate | undefined,
): string {
  return body.urgency ?? template?.urgency ?? 'normal';
}

function resolveNotificationTitle(
  body: { title?: string },
  template: NotifyTemplate | undefined,
  scope: string,
  data: Record<string, unknown>,
): string {
  if (body.title) return body.title;
  return template ? template.title(data as Record<string, any>) : scope;
}

function resolveNotificationBody(
  body: { body?: string },
  template: NotifyTemplate | undefined,
  data: Record<string, unknown>,
): string | undefined {
  if (body.body) return body.body;
  return template ? template.body(data as Record<string, any>) : undefined;
}

/** Preference defaults (#2119): both channels default on when no row exists. */
function resolvePreferenceFlags(
  pref: { email: boolean | null; inapp: boolean | null } | undefined,
): { emailEnabled: boolean | null; inappEnabled: boolean | null } {
  return {
    emailEnabled: pref ? pref.email : true,
    inappEnabled: pref ? pref.inapp : true,
  };
}

/**
 * Deliver the in-app leg (WS push, #1644) and report which channels landed.
 * Extracted from POST (#2119) so the nested delivered-check doesn't add to
 * its complexity — no behavior change: 'inapp' is still recorded whenever
 * the preference is on, and 'ws' only when a socket actually received it.
 */
async function resolveInAppChannels(
  inappEnabled: boolean | null,
  to: string,
  frame: ReturnType<typeof buildNotificationFrame>,
): Promise<string[]> {
  if (!inappEnabled) return [];
  const delivered = await pushNotificationToDid(to, frame);
  return delivered ? ['inapp', 'ws'] : ['inapp'];
}

/**
 * #2588 — Reach shares the existing per-DID phone subscriptions. Respect the
 * in-app preference, require a delivery id, and never forward caller-supplied
 * title/body/url or message content onto a phone's lock screen.
 */
function pushReachToPhone(
  scope: string,
  inappEnabled: boolean | null,
  to: string,
  data: Record<string, unknown>,
): void {
  if (scope !== 'agent.reach.delivered' || !inappEnabled) return;
  if (typeof data.reachId !== 'string' || data.reachId.length === 0) return;
  void pushWebNotificationToOperator(to, {
    title: 'New Reach message',
    body: 'A Reach sender sent you a message.',
    url: `/jin?lane=inbox&reachId=${encodeURIComponent(data.reachId)}`,
  });
}

/**
 * Resolve + send the email leg when enabled, and report which channels
 * landed alongside the raw outcome (still needed for the response body).
 * Extracted from POST (#2119) so the nested delivered-check doesn't add to
 * its complexity — no behavior change.
 */
async function resolveEmailChannel(
  emailEnabled: boolean | null,
  template: NotifyTemplate | undefined,
  to: string,
  data: Record<string, unknown>,
  log: { error: (obj: Record<string, unknown>, msg: string) => void },
  context: { notifId: string; sender: NotifySender; scope: string },
): Promise<{ channels: string[]; emailResult: EmailDeliveryResult | null }> {
  if (!emailEnabled || !template?.email) return { channels: [], emailResult: null };
  const emailResult = await resolveAndSendEmail(to, data, template, log, context);
  return { channels: emailResult.delivered ? ['email'] : [], emailResult };
}

/** The specialized helper commits its dedupe claim before sending email. */
async function resolveConnectionRequestEmail(
  emailEnabled: boolean | null,
  template: NotifyTemplate | undefined,
  to: string,
  data: Record<string, unknown>,
  log: { error: (obj: Record<string, unknown>, msg: string) => void },
  context: { notifId: string; sender: NotifySender; scope: string },
): Promise<EmailDeliveryResult | null> {
  if (!emailEnabled || !template?.email) return null;
  try {
    return await deliverConnectionRequestEmail({
      recipientDid: to,
      fromDid: data.fromDid,
      notificationId: context.notifId,
      deliver: (email) => resolveAndSendEmail(to, data, template, log, context, email),
    });
  } catch {
    log.error({ id: context.notifId }, 'Connection request email delivery unavailable');
    return { delivered: false, emailResolved: false, error: 'Email delivery unavailable' };
  }
}

export const POST = withLogger('kernel', async (request, { log }) => {
  const cors = corsHeaders(request);

  const auth = await authenticateNotifySender(request, 'notify:send', cors);
  if (auth.response) return auth.response;

  let body: {
    to: string;
    scope: string;
    title?: string;
    body?: string;
    data?: Record<string, unknown>;
    urgency?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400, headers: cors });
  }

  const { to, scope } = body;
  const data = sanitizeConnectionRequestData(scope, body.data ?? {});
  if (!to || !scope) {
    return NextResponse.json({ error: 'Missing required fields: to, scope' }, { status: 400, headers: cors });
  }

  // #2059 — operator.approval.requested carries a proposal that must never
  // include secret values, and must be addressed to the configured operator
  // DID (never an arbitrary recipient) so the /jin confirm card can only
  // ever reach the one identity allowed to decide it. #2152 widens the
  // vocabulary (open source/kind, bounded detail, hash-covers-detail) but
  // the guard still normalizes before POST proceeds.
  const operatorApprovalGuard = await rejectInvalidOperatorApprovalRequest(scope, data, to, cors);
  if (operatorApprovalGuard.response) return operatorApprovalGuard.response;
  // Hash validation consumed the original wire detail. Notifications and all
  // deliveries must use the same public projection as the approval row.
  if (operatorApprovalGuard.normalized) data.detail = operatorApprovalGuard.normalized.detail;
  const recipientDid = notificationRecipient(to, operatorApprovalGuard.normalized);
  const sender = await resolvePaymentMailSender({ internal: auth.internal, sender: auth.sender, scope, to: recipientDid, data });

  // Resolve template (#1510 — DB row when enabled, else the in-code registry).
  const template = await getTemplate(scope);
  const urgency = resolveNotificationUrgency(body, template);
  const title = resolveNotificationTitle(body, template, scope, data);
  const notifBody = resolveNotificationBody(body, template, data);

  // Look up preferences (default: email + inapp both on)
  const [pref] = await db
    .select()
    .from(preferences)
    .where(and(eq(preferences.did, recipientDid), eq(preferences.scope, scope)))
    .limit(1);

  const { emailEnabled, inappEnabled } = resolvePreferenceFlags(pref);

  // Store notification. `createdAt` is set explicitly rather than left to the
  // column default so the WS frame below carries the same timestamp the row does
  // — a client that receives the push and later reads the row must not see two
  // different creation times for one notification.
  const id = `ntf_${nanoid(16)}`;
  const createdAt = new Date();
  await db.insert(notifications).values({
    id,
    recipientDid,
    scope,
    urgency,
    title,
    body: notifBody ?? null,
    data: data as any,
    channelsSent: [],
    read: false,
    createdAt,
  });

  // Real-time push down any socket the recipient has open (#1644). Gated on the
  // in-app preference because a WS frame *is* in-app delivery, and awaited only
  // so `channelsSent` can record whether anyone was actually listening — the
  // push itself never fails the request.
  const inAppChannels = await resolveInAppChannels(
    inappEnabled,
    recipientDid,
    buildNotificationFrame({ id, scope, title, body: notifBody, data, createdAt }),
  );
  pushReachToPhone(scope, inappEnabled, recipientDid, data);

  // Send email if enabled and template has email config (#1854: the result
  // is a structured outcome, not a boolean, so the response below can be
  // honest about whether the email leg actually delivered).
  const emailDelivery = scope === CONNECTION_REQUEST_SCOPE
    ? { channels: [], emailResult: null }
    : await resolveEmailChannel(emailEnabled, template, recipientDid, data, log, { notifId: id, sender, scope });
  const { channels: emailChannels } = emailDelivery;
  let { emailResult } = emailDelivery;

  const channelsSent: string[] = [...inAppChannels, ...emailChannels];

  // Update channels_sent
  if (channelsSent.length > 0) {
    await db
      .update(notifications)
      .set({ channelsSent })
      .where(eq(notifications.id, id));
  }
  if (scope === CONNECTION_REQUEST_SCOPE) {
    emailResult = await resolveConnectionRequestEmail(emailEnabled, template, recipientDid, data, log, { notifId: id, sender, scope });
  }

  // #2059 — persist the proposal lifecycle row alongside the notification.
  // Validated + normalized above (#2152: open source/kind, bounded detail,
  // verified contentHash), so `operatorApprovalGuard.normalized` is known-shaped here.
  if (scope === OPERATOR_APPROVAL_REQUESTED_SCOPE && operatorApprovalGuard.normalized) {
    await recordApprovalRequested({
      proposalId: data.proposalId as string,
      operatorDid: to,
      source: operatorApprovalGuard.normalized.source,
      kind: operatorApprovalGuard.normalized.kind,
      summary: data.summary as string,
      keysTouched: (data.keysTouched as string[] | undefined) ?? [],
      detail: operatorApprovalGuard.normalized.detail,
      contentHash: operatorApprovalGuard.normalized.contentHash,
      notificationId: id,
      signerDid: resolveSignerDid(data),
    });
  }

  // #1854: `sent` used to be hardcoded `true` regardless of delivery outcome.
  // When email was actually attempted, the response now reflects whether it
  // was delivered; when it wasn't attempted (no email channel requested, or
  // the recipient has it disabled), the notification itself still succeeded
  // via its other channels, so `sent` stays true — there was nothing to fail.
  return NextResponse.json(buildResponseBody(id, emailResult), { headers: cors });
});
