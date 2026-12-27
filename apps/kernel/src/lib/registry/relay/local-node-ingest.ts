import { ingestOperations } from '@metalabel/dfos-web-relay';
import { createLogger } from '@imajin/logger';
import { db } from '@/src/db';
import { PostgresRelayStore } from './postgres-store';

const log = createLogger('kernel');

/**
 * Trusted in-process node writer only, never a route or a caller-supplied batch.
 * The protocol still verifies signatures, dependencies and every operation.
 * No HTTP auth bypass, peer configuration change or replacement relay identity.
 * Existing relay projection/gossip workers observe the retained operation log.
 */
export async function ingestLocalNodeOperations(operations: string[]): Promise<boolean> {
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
