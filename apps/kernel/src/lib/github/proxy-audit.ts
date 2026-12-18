import { db, attestations } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import type { GitAuthority } from './git-authority';
import type { FallbackDisposition } from './proxy-layers';
import type { AttestationType } from '@imajin/auth';
import { randomUUID } from 'node:crypto';

interface AuditTarget { repo: string | null; operation: string; requestHash?: string }

/** Immutable intent + HTTP outcome, never headers, bodies, JWTs, or raw exceptions. */
export function githubProxyAudit(
  serving: GitAuthority, target: AuditTarget, type: AttestationType,
  fallback: FallbackDisposition, request: Request,
) {
  const requestId = request.headers.get('x-imajin-request-id');
  const correlation = { requestId: requestId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(requestId) ? requestId : randomUUID() };
  let metadata = target;
  let started = false;
  const record = async (phase: string, outcome?: string, status?: number) => {
    const audit = await prepareMechanicalAttestation({
      subjectDid: serving.ownerDid, type, contextId: metadata.repo, contextType: 'github',
      payload: {
        actorDid: serving.actorDid, ownerDid: serving.ownerDid, grantId: serving.grantId ?? null,
        patLabel: serving.patLabel ?? null, credential: serving.credential ?? null, layer: serving.layer ?? null,
        fallback, ...correlation, repo: metadata.repo, operation: metadata.operation, phase,
        ...(metadata.requestHash ? { requestHash: metadata.requestHash } : {}),
        ...(outcome ? { outcome, status: status ?? null } : {}),
      },
    });
    await db.insert(attestations).values(audit);
  };
  return {
    requested: async (value = target) => {
      metadata = value;
      await record('requested');
      started = true;
    },
    result: async (serve: () => Promise<Response>): Promise<Response> => {
      let response: Response;
      try {
        response = await serve();
      } catch (error) {
        if (started) await record('outcome', 'unavailable');
        throw error;
      }
      if (started) {
        try {
          let outcome: string;
          if (response.status >= 500) outcome = 'unavailable';
          else outcome = response.ok ? 'succeeded' : 'refused';
          await record('outcome', outcome, response.status);
        } catch {
          await response.body?.cancel().catch(() => undefined);
          // Audit failure must not become a credential/layer retry.
          throw new Error('GitHub outcome attestation unavailable');
        }
      }
      return response;
    },
  };
}
