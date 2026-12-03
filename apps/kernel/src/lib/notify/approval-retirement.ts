import { z } from 'zod';
import { verify, type SignedMessage } from '@imajin/auth';
import { createDbResolver } from '@imajin/auth/resolve-db';
import { eq } from 'drizzle-orm';
import { db, identities, operatorApprovals } from '@/src/db';
import { effectiveContentHash, toWireContentHash } from './operator-approvals';
import { verifyApprovalBridge } from './operator-approval-bridge';
import { expireApproval } from './approval-expiry';

/** No session/app/internal credential can substitute for the requesting signer's proof. */
export const approvalRetirementSchema = z.object({
  from: z.string().min(1).max(200),
  type: z.enum(['human', 'agent']),
  timestamp: z.number().finite(),
  payload: z.object({
    action: z.literal('operator.approval.retire'),
    proposalId: z.string().min(1).max(200),
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    state: z.enum(['expired', 'superseded']),
    reason: z.string().min(1).max(2000).refine(value => value.trim().length > 0),
  }).strict(),
  signature: z.string().regex(/^[a-f0-9]{128}$/i),
}).strict();

export type ApprovalRetirementReport = z.infer<typeof approvalRetirementSchema>;
type RetirementResult = { ok: true; status: 'expired'; state: 'expired' | 'superseded' }
  | { ok: false; status: number; error: string };

function existingRetirement(previous: ApprovalRetirementReport, report: ApprovalRetirementReport): RetirementResult {
  const same = previous.from === report.from && previous.payload.state === report.payload.state
    && previous.payload.reason === report.payload.reason && previous.payload.contentHash === report.payload.contentHash;
  return same
    ? { ok: true, status: 'expired', state: report.payload.state }
    : { ok: false, status: 409, error: 'A different terminal outcome is already recorded' };
}

/** A successful, authoritative source inventory can report absence; failed inventories must not call this. */
export async function retireSignerApproval(report: ApprovalRetirementReport): Promise<RetirementResult> {
  const signer = await createDbResolver(db, identities)(report.from);
  if (!signer?.publicKey || !(await verify(report as SignedMessage, signer.publicKey)).valid) {
    return { ok: false, status: 401, error: 'A fresh signature from the registered requesting signer is required' };
  }
  const { proposalId, contentHash, state, reason } = report.payload;
  const [row] = await db.select().from(operatorApprovals).where(eq(operatorApprovals.proposalId, proposalId)).limit(1);
  if (!row) return { ok: false, status: 404, error: 'Proposal not found' };
  // signerDid on legacy notify ingestion is only a routing hint. Verify the original signed request too.
  if (row.signerDid !== report.from || !await verifyApprovalBridge(row)) {
    return { ok: false, status: 403, error: 'Only the verified original requesting signer may retire this proposal' };
  }
  if (toWireContentHash(effectiveContentHash(row)) !== contentHash) {
    return { ok: false, status: 409, error: 'contentHash does not match the original proposal' };
  }
  const previous = row.outcome?.approvalExpiry as { report?: ApprovalRetirementReport } | undefined;
  if (row.status === 'expired' && previous?.report) {
    return existingRetirement(previous.report, report);
  }
  if (!await expireApproval(row, reason, report)) {
    return { ok: false, status: 409, error: 'Proposal is no longer pending or approved-not-applied' };
  }
  return { ok: true, status: 'expired', state };
}
