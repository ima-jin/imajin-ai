import {
  recordConnectorRegistration, revokeConnectorRegistration,
} from '@/src/lib/kernel/connector-registry-store';
import {
  INVENTORY_SCOPE, POLL_INTERVAL_MS, TailscaleError, inventoryView, parseConnection, validateEvents,
  verifyWebhook, type InventoryState, type OAuthCredential,
} from './protocol';
import { fetchInventory } from './client';
import { inventoryPrincipals, readState, tailscaleCredential, withInventoryLock, writeState } from './store';
import { publishScopes } from './scope-manifest';

export async function connectionStatus(did: string) {
  const [state, secretSealed, credentialPending] = await Promise.all([
    readState(did), tailscaleCredential.secretSealed(did), tailscaleCredential.secretPending(did),
  ]);
  const view = inventoryView(state && { ...state, connected: state.connected && secretSealed });
  return { ...view, secretSealed, credentialPending, webhookPath: `/tailscale/api/webhook?principal=${encodeURIComponent(did)}` };
}

/** Explicit Connect grants this read surface; no provider write scope exists. */
export async function connect(did: string, input: unknown) {
  const { config, credential } = parseConnection(input);
  return withInventoryLock(did, async () => {
    const devices = await fetchInventory(config, credential);
    const seal = await tailscaleCredential.sealAndGrant(did, JSON.stringify(credential));
    const now = new Date().toISOString();
    await writeState(did, {
      ...config, connected: true, devices, lastSuccessAt: now, lastAttemptAt: now,
    });
    await publishScopes(did, [INVENTORY_SCOPE]);
    await recordConnectorRegistration({
      ownerDid: did, provider: 'tailscale', sealedKeyField: tailscaleCredential.secretField(did),
    }, 'primary');
    return { sealed: true, credentialPending: seal.grantId === null };
  });
}

/** Signed vault snapshots retain removed/untagged history, but only current devices are exposed. */
export function revoke(did: string) {
  return withInventoryLock(did, async () => {
    // Kill custody first, so even a subsequent projection failure stops future syncs.
    await tailscaleCredential.revokeGrant(did);
    const state = await readState(did);
    if (state) await writeState(did, { ...state, connected: false });
    await publishScopes(did, []);
    await revokeConnectorRegistration(did, 'tailscale', 'primary');
    return { revoked: true, stale: true };
  });
}

async function requireInventoryGrant(did: string) {
  if (!await tailscaleCredential.resolveActiveGrant(did, INVENTORY_SCOPE)) {
    throw new TailscaleError(403, 'An active tailscale:read grant is required');
  }
}

export async function readInventory(did: string) {
  await requireInventoryGrant(did);
  const state = await readState(did);
  return inventoryView(state && { ...state, connected: state.connected && await tailscaleCredential.secretSealed(did) });
}

async function credentialFor(did: string): Promise<OAuthCredential> {
  const value = await tailscaleCredential.requireSecret(did, INVENTORY_SCOPE);
  return JSON.parse(value) as OAuthCredential;
}

async function refresh(did: string, state: InventoryState, credential: OAuthCredential) {
  const lastAttemptAt = new Date().toISOString();
  let devices;
  try {
    devices = await fetchInventory(state, credential);
  } catch {
    // Only safe machine state is stored; never the exception or upstream payload.
    await writeState(did, { ...state, lastAttemptAt });
    throw new TailscaleError(502, 'Tailscale refresh unavailable');
  }
  await writeState(did, { ...state, devices, lastAttemptAt, lastSuccessAt: new Date().toISOString() });
}

export function receiveWebhook(did: string, body: string, signature: string | null) {
  return withInventoryLock(did, async () => {
    const state = await readState(did);
    if (!state?.connected) throw new TailscaleError(403, 'Connector is not active');
    const credential = await credentialFor(did);
    if (!verifyWebhook(body, signature, credential.webhookSecret)) {
      throw new TailscaleError(401, 'Invalid webhook signature');
    }
    validateEvents(body, state.tailnet);
    // No permanent write, including failure/stale markers, occurs before verification.
    await refresh(did, state, credential);
    return { refreshed: true };
  });
}

export async function pollInventory(now = Date.now()): Promise<void> {
  for (const did of await inventoryPrincipals()) {
    try {
      await withInventoryLock(did, async () => {
        const state = await readState(did);
        if (!state?.connected || now - Date.parse(state.lastAttemptAt) < POLL_INTERVAL_MS) return;
        await refresh(did, state, await credentialFor(did));
      });
    } catch { /* One revoked/expired/unavailable connector must not stop other principals. */ }
  }
}
