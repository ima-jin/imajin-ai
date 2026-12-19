import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { canonicalize, crypto as authCrypto } from '@imajin/auth';

interface CostEnvelope {
  type: string;
  subjectDid: string;
  contextId: string;
  contextType: string;
  payload: Record<string, unknown>;
  issuedAtMs: number;
  signature: string;
}

/** Offline: the pinned public key and saved response are the only inputs. */
export function verifyUsageCost(envelope: CostEnvelope, publicKey: string): boolean {
  if (envelope.type !== 'usage.cost-to-date'
    || envelope.contextType !== 'usage.cost-to-date'
    || envelope.contextId !== `usage-cost-to-date:${envelope.subjectDid}`
    || !Number.isSafeInteger(envelope.issuedAtMs)) return false;
  try {
    return authCrypto.verifySync(envelope.signature, canonicalize({
      subject_did: envelope.subjectDid, type: envelope.type,
      context_id: envelope.contextId, context_type: envelope.contextType,
      payload: envelope.payload, issued_at: envelope.issuedAtMs,
    }), publicKey);
  } catch {
    return false;
  }
}

export function verifyUsageCostStdin(
  publicKey: string | undefined,
  readInput = () => readFileSync(0, 'utf8'),
): boolean {
  if (!publicKey) throw new Error('Missing public key');
  return verifyUsageCost(JSON.parse(readInput()), publicKey);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const valid = verifyUsageCostStdin(process.argv[2]);
    console.log(valid ? 'Signature verified' : 'Signature verification failed');
    process.exitCode = valid ? 0 : 1;
  } catch {
    console.error('Usage: pnpm exec tsx scripts/verify-usage-cost.ts PINNED_PUBLIC_KEY_HEX < response.json');
    process.exitCode = 1;
  }
}
