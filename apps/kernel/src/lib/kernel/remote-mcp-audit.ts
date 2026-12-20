import { createHash, randomUUID } from 'node:crypto';
import { db, attestations } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { ExternalMcpError } from './external-mcp-policy';

export interface RemoteCallEvidence {
  response(status: number): void;
  chunk(value: Uint8Array): void;
  complete(): void;
}
interface RemoteCallRecord {
  agentDid: string;
  actingForDid: string;
  grantId: string;
  readGrantId: string;
  connectionId: string;
  connectionName: string;
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
}

/** Explicit request metadata only; custody, headers and raw errors never enter the record. */
export async function auditedRemoteMcpCall(
  call: RemoteCallRecord,
  serve: (evidence: RemoteCallEvidence) => Promise<Record<string, unknown>>,
) {
  const requestId = randomUUID();
  // Freeze the agent's JSON request so both halves describe exactly the same call.
  const metadata = structuredClone(call);
  const hash = createHash('sha256');
  let status: number | null = null;
  let size = 0;
  let complete = false;
  const evidence: RemoteCallEvidence = {
    response(value) { status = value; },
    chunk(value) { hash.update(value); size += value.byteLength; },
    complete() { complete = true; },
  };
  const record = async (phase: 'requested' | 'outcome', outcome?: string) => {
    try {
      const row = await prepareMechanicalAttestation({
        subjectDid: metadata.actingForDid, type: 'connector.external-mcp',
        contextId: metadata.connectionId, contextType: 'remote-mcp',
        payload: {
          ...metadata, requestId, phase, occurredAt: new Date().toISOString(),
          ...(phase === 'outcome' ? {
            outcome, status, responseHash: status === null ? null : hash.copy().digest('hex'),
            responseSize: size, responseComplete: complete,
          } : {}),
        },
      });
      await db.insert(attestations).values(row);
    } catch {
      throw new ExternalMcpError(503, 'Remote MCP call record unavailable');
    }
  };
  await record('requested');
  let result: Record<string, unknown>;
  try {
    result = await serve(evidence);
  } catch (error) {
    await record('outcome', 'unavailable');
    throw error;
  }
  await record('outcome', result.isError ? 'tool-error' : 'succeeded');
  return result;
}
