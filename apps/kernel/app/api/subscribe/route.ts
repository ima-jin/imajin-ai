import { NextResponse } from 'next/server';
import { settleFormResponse } from '@imajin/config';
import { z } from 'zod';
import { db, contacts, mailingLists, subscriptions, publicFormSubmissions } from '@/src/db';
import { guardPublicForm } from '@/src/lib/public-form-guard';
import { readAlphaBody } from '@/src/lib/alpha/read-body';

const input = z.object({
  email: z.string().max(254).trim().pipe(z.email()).transform(value => value.toLowerCase()),
  source: z.string().max(200).default('subscribe'),
  website: z.unknown().optional(), formToken: z.unknown().optional(),
});
const HEADERS = { 'Cache-Control': 'no-store' };

/** Never send email to an address asserted by anonymous intake. */
export async function POST(request: Request) {
  const startedAt = Date.now();
  let body: unknown;
  try { body = await readAlphaBody(request); }
  catch { return NextResponse.json({ error: 'Invalid or oversized request.' }, { status: 400, headers: HEADERS }); }
  const parsed = input.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid email or source.' }, { status: 400, headers: HEADERS });
  const { email, source } = parsed.data;
  try {
    const status = await guardPublicForm('subscribe', parsed.data, email);
    await db.transaction(async tx => {
      await tx.insert(publicFormSubmissions).values({ scope: 'subscribe', status, payload: { email, source } });
      if (status === 'suspected_spam') return;
      const [list] = await tx.insert(mailingLists).values({
        slug: 'updates', name: 'Imajin Updates', description: 'Progress updates',
      }).onConflictDoUpdate({ target: mailingLists.slug, set: { slug: 'updates' } }).returning();
      // Preserve verification and provenance on existing contacts.
      const [contact] = await tx.insert(contacts).values({ email, source, isVerified: false })
        .onConflictDoUpdate({ target: contacts.email, set: { updatedAt: new Date() } }).returning();
      await tx.insert(subscriptions).values({ contactId: contact.id, mailingListId: list.id })
        .onConflictDoUpdate({
          target: [subscriptions.contactId, subscriptions.mailingListId],
          set: { status: 'subscribed', subscribedAt: new Date(), unsubscribedAt: null },
        });
    });
    await settleFormResponse(startedAt);
    return NextResponse.json({ success: true, message: 'Thank you — your request has been received.' }, { headers: HEADERS });
  } catch {
    return NextResponse.json({ error: 'Could not save your request. Please try again later.' }, { status: 503, headers: HEADERS });
  }
}
