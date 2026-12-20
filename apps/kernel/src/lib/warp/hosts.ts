import { loadAndUnseal, sealAndStore } from '@/src/lib/vault';
import { parseWorkerHost, parseWorkerHosts } from './host-policy';
import { WarpHostError } from './errors';

/** Reuse the signed per-DID vault configuration rail, not a node-wide default. */
export function warpHostsField(did: string): string {
  return `warp-worker-hosts:${did}`;
}

export async function readWorkerHosts(did: string): Promise<string[]> {
  try {
    const stored = await loadAndUnseal(warpHostsField(did));
    return stored === undefined ? [] : parseWorkerHosts(JSON.parse(stored));
  } catch {
    throw new WarpHostError(503, 'warp_hosts_unavailable', 'Worker registration unavailable; no run dispatched');
  }
}

export async function writeWorkerHosts(did: string, value: unknown): Promise<string[]> {
  const hosts = parseWorkerHosts(value);
  await sealAndStore(warpHostsField(did), JSON.stringify(hosts));
  return hosts;
}

/** No node, personal-session, environment or hosted-compute fallback. */
export async function authorizeWorkerHost(did: string, value: unknown): Promise<void> {
  const host = parseWorkerHost(value);
  if (host === undefined) return;
  if (!(await readWorkerHosts(did)).includes(host)) {
    throw new WarpHostError(403, 'warp_host_forbidden', 'Worker is not registered for the acting principal; no run dispatched');
  }
}
