import { createLogger } from '@imajin/logger';

const log = createLogger('kernel');
type NodeOperationWriter = (operations: string[]) => Promise<boolean>;
const WRITER = Symbol.for('imajin.dfos.local-node-writer');
const scope = globalThis as typeof globalThis & { [WRITER]?: NodeOperationWriter };

/** Kernel composition only; never registered from request input or an env selector. */
export function registerLocalNodeWriter(writer: NodeOperationWriter): void {
  scope[WRITER] = writer;
}

/**
 * Trusted in-process node writer only, never a route or a caller-supplied batch.
 * The kernel injects its verified SQL writer before serving requests. Shared
 * auth/mail consumers must not initialize relay stores merely by importing DFOS.
 * Missing registration fails closed; there is no HTTP or in-memory fallback.
 */
export async function ingestLocalNodeOperations(operations: string[]): Promise<boolean> {
  try {
    const writer = scope[WRITER];
    if (!writer) {
      log.error({}, 'Local node relay writer is not registered');
      return false;
    }
    return await writer(operations);
  } catch {
    log.error({}, 'Local node relay ingest failed');
    return false;
  }
}
