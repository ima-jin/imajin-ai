/**
 * GET /api/subscribe/status?email=...
 * Returns the subscription status for an email address.
 *
 * PATCH /api/subscribe/status
 * Toggle subscription on/off. Body: { email, subscribed: boolean }
 */

import { NextRequest, NextResponse } from 'next/server';
import { db, contacts, subscriptions, mailingLists, publicFormSubmissions } from '@/src/db';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { settleFormResponse } from '@imajin/config';
import { guardPublicForm } from '@/src/lib/public-form-guard';
import { readAlphaBody } from '@/src/lib/alpha/read-body';

export async function GET(request: NextRequest) {
  const email = request.nextUrl.searchParams.get('email');
  if (!email) {
    return NextResponse.json({ subscribed: false });
  }

  const normalized = email.toLowerCase().trim();

  const contact = await db.query.contacts.findFirst({
    where: eq(contacts.email, normalized),
  });

  if (!contact) {
    return NextResponse.json({ subscribed: false });
  }

  const [sub] = await db
    .select({ status: subscriptions.status, listName: mailingLists.name })
    .from(subscriptions)
    .innerJoin(mailingLists, eq(mailingLists.id, subscriptions.mailingListId))
    .where(and(
      eq(subscriptions.contactId, contact.id),
      eq(mailingLists.slug, 'updates'),
    ))
    .limit(1);

  return NextResponse.json({
    subscribed: sub?.status === 'subscribed',
  });
}

export async function PATCH(request: NextRequest) {
  const startedAt = Date.now();
  let body: unknown;
  try { body = await readAlphaBody(request); }
  catch { return NextResponse.json({ error: 'Invalid subscription request' }, { status: 400 }); }
  const parsed = z.object({
    email: z.string().max(254).trim().pipe(z.email()).transform(value => value.toLowerCase()),
    subscribed: z.boolean(), website: z.unknown().optional(), formToken: z.unknown().optional(),
  }).safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid subscription request' }, { status: 400 });
  const { email, subscribed } = parsed.data;
  try {
    const status = await guardPublicForm('subscribe', parsed.data, email);
    await db.insert(publicFormSubmissions).values({ scope: 'subscribe-status', status, payload: { email, subscribed } });
    if (status === 'ok') await setSubscription(email, subscribed);
    await settleFormResponse(startedAt);
    return NextResponse.json({ subscribed }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Subscription update unavailable' }, { status: 503 });
  }
}

async function setSubscription(email: string, subscribed: boolean) {
  // Get or create the updates mailing list
  let list = await db.query.mailingLists.findFirst({
    where: eq(mailingLists.slug, 'updates'),
  });
  if (!list) {
    const [newList] = await db.insert(mailingLists).values({
      slug: 'updates',
      name: 'Imajin Updates',
      description: 'Progress updates on sovereign infrastructure',
    }).returning();
    list = newList;
  }

  // Get or create contact
  let contact = await db.query.contacts.findFirst({
    where: eq(contacts.email, email),
  });
  if (!contact) {
    const [newContact] = await db.insert(contacts).values({
      email,
      source: 'profile',
      isVerified: false, // An asserted email is not proof of mailbox ownership.
    }).returning();
    contact = newContact;
  }

  // Find existing subscription
  const existingSub = await db.query.subscriptions.findFirst({
    where: and(
      eq(subscriptions.contactId, contact.id),
      eq(subscriptions.mailingListId, list.id),
    ),
  });

  if (subscribed) {
    if (existingSub) {
      await db.update(subscriptions)
        .set({ status: 'subscribed', subscribedAt: new Date(), unsubscribedAt: null })
        .where(eq(subscriptions.id, existingSub.id));
    } else {
      await db.insert(subscriptions).values({
        contactId: contact.id,
        mailingListId: list.id,
      });
    }
  } else if (existingSub) {
    await db.update(subscriptions)
      .set({ status: 'unsubscribed', unsubscribedAt: new Date() })
      .where(eq(subscriptions.id, existingSub.id));
  }

}
