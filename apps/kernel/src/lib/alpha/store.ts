import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FormVerdict } from '@imajin/config';
import { notify } from '@imajin/notify';
import { db, alphaSubmissions, attestations } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { getOperatorDid } from '@/src/lib/notify/operator-approvals';
import type { AlphaIntent, AlphaSubmissionInput, AlphaSubmissionsPage } from './contract';

export async function storeAlphaSubmission(input: AlphaSubmissionInput, status: FormVerdict = 'ok'): Promise<void> {
  await db.insert(alphaSubmissions).values({ ...input, status });
  if (status === 'suspected_spam') return;
  // The existing notification path is best-effort. Neither its payload nor
  // its logs get submission content, and there is no new email template.
  try {
    const operator = await getOperatorDid();
    if (operator) await notify.send({
      to: operator,
      scope: 'alpha.submitted',
      title: 'New alpha request',
      body: 'A new alpha request is available on /jin.',
      data: { url: '/jin#alpha-submissions' },
    });
  } catch {
    // The request is already durable; notification outages must not invite a duplicate.
  }
}

/** Mutation and signed, PII-free audit either both commit or neither does. */
export async function triageAlphaSubmissions(ids: string[], action: 'mark_spam' | 'delete', operatorDid: string): Promise<number> {
  return db.transaction(async tx => {
    const affected = action === 'delete'
      ? await tx.delete(alphaSubmissions).where(inArray(alphaSubmissions.id, ids)).returning({ id: alphaSubmissions.id })
      : await tx.update(alphaSubmissions).set({ status: 'suspected_spam' })
        .where(and(inArray(alphaSubmissions.id, ids), eq(alphaSubmissions.status, 'ok'))).returning({ id: alphaSubmissions.id });
    if (affected.length) {
      const audit = await prepareMechanicalAttestation({
        subjectDid: operatorDid, type: 'public-form.triaged', contextId: null, contextType: 'alpha',
        payload: { action, ids: affected.map(row => row.id).sort(), actor: operatorDid },
      });
      await tx.insert(attestations).values(audit);
    }
    return affected.length;
  });
}

const PAGE_SIZE = 50;
export async function listAlphaSubmissions(intent: AlphaIntent | undefined, offset: number, showSpam = false): Promise<AlphaSubmissionsPage> {
  const rows = await db.select().from(alphaSubmissions)
    .where(and(intent ? eq(alphaSubmissions.intent, intent) : undefined,
      showSpam ? undefined : eq(alphaSubmissions.status, 'ok')))
    .orderBy(desc(alphaSubmissions.createdAt), desc(alphaSubmissions.id))
    .limit(PAGE_SIZE + 1).offset(offset);
  return {
    submissions: rows.slice(0, PAGE_SIZE).map(row => ({ ...row, createdAt: row.createdAt.toISOString() })),
    hasMore: rows.length > PAGE_SIZE,
  };
}
