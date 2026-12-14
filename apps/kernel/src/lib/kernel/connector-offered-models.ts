import { loadAndUnseal, sealAndStore } from '@/src/lib/vault';
import { validOfferedModelIds } from '@/src/lib/inference/offered-models';

const field = (connector: string, ownerDid: string) => `${connector}-offered-model-ids:${ownerDid}`;

/** Sibling v1 node-sealed configuration, exactly like the model-id pick seam. */
export async function loadOfferedModelIds(connector: string, ownerDid: string): Promise<string[] | undefined> {
  try {
    const raw = await loadAndUnseal(field(connector, ownerDid));
    if (raw === undefined) return undefined;
    const value: unknown = JSON.parse(raw);
    if (!validOfferedModelIds(value)) throw new Error('Invalid configuration');
    return value;
  } catch {
    // Parse/vault exceptions can contain the sealed value. Never propagate them.
    throw new Error('Offered model configuration unavailable');
  }
}

export async function storeOfferedModelIds(connector: string, ownerDid: string, ids: string[]): Promise<void> {
  await sealAndStore(field(connector, ownerDid), JSON.stringify(ids));
}
