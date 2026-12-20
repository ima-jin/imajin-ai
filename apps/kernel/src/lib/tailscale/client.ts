import { projectDevices, TailscaleError, type OAuthCredential, type TailnetConfig } from './protocol';

const API = 'https://api.tailscale.com/api/v2';
const READ_SCOPE = 'devices:core:read';

async function providerJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new TailscaleError(502, 'Tailscale read failed');
  // Never include upstream response text or transport errors in errors/logs.
  try { return await response.json(); } catch { throw new TailscaleError(502, 'Invalid Tailscale response'); }
}

/** Downscope every exchange; short-lived access tokens stay in this stack only. */
export async function fetchInventory(config: TailnetConfig, credential: OAuthCredential) {
  try {
    const response = await fetch(`${API}/oauth/token`, {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials', client_id: credential.clientId,
        client_secret: credential.clientSecret, scope: READ_SCOPE,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const token = await providerJson(response) as { access_token?: unknown; scope?: unknown; token_type?: unknown };
    if (typeof token.access_token !== 'string' || !token.access_token
      || token.token_type?.toString().toLowerCase() !== 'bearer'
      || token.scope !== READ_SCOPE) {
      throw new TailscaleError(502, 'Tailscale must issue a devices:core:read token only');
    }
    const devices = await fetch(`${API}/tailnet/${encodeURIComponent(config.tailnet)}/devices?fields=all`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    });
    return projectDevices(await providerJson(devices), config.tags);
  } catch (error) {
    if (error instanceof TailscaleError) throw error;
    throw new TailscaleError(502, 'Tailscale read unavailable');
  }
}
