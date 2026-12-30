import { ingestOperations } from '@metalabel/dfos-web-relay';
import { createLogger } from '@imajin/logger';
import { db } from '@/src/db';
import { PostgresRelayStore } from './postgres-store';
import { registerLocalNodeWriter } from './local-node-ingest';

const log = createLogger('kernel');

/** The same verified local writer serves kernel boot and standalone genesis tools. */
export async function writeLocalNodeOperations(operations: string[]): Promise<boolean> {
  try {
    const results = await ingestOperations(operations, new PostgresRelayStore(db));
    const accepted = results.length === operations.length
      && results.every(result => result.status === 'new' || result.status === 'duplicate');
    if (!accepted) log.error({}, 'Local node relay ingest did not accept all operations');
    return accepted;
  } catch {
    log.error({}, 'Local node relay ingest failed');
    return false;
  }
}

export function registerKernelNodeWriter(): void {
  registerLocalNodeWriter(writeLocalNodeOperations);
}
