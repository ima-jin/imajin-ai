import { createHash, createPrivateKey } from 'node:crypto';
import { loadAndUnseal, sealAndStoreV2 } from '@/src/lib/vault';
import { assertConnectionNotRemoved } from '@/src/lib/kernel/connector-connection-status';
import { connectionVaultField } from '@/src/lib/kernel/connection-slots';
import { readConnectorRegistration } from '@/src/lib/kernel/connector-registry-store';
import { mintAppJwt, mintInstallationToken, type OrgAppCredential } from './org-provisioning';
import { githubAccountLogin } from './account-identity';

export const installationField = (ownerDid: string, slot: string) =>
  connectionVaultField('github-installation', ownerDid, slot);

/** Validate without retaining parser or crypto errors, which may contain input. */
export function installationCredential(value: unknown): OrgAppCredential | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (typeof data.appId !== 'string' || !/^[1-9]\d{0,19}$/.test(data.appId)
    || typeof data.installationId !== 'string' || !/^[1-9]\d{0,19}$/.test(data.installationId)
    || typeof data.privateKeyPem !== 'string' || data.privateKeyPem.length > 16384) return null;
  try {
    const key = createPrivateKey(data.privateKeyPem);
    if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return null;
  } catch { return null; }
  return { appId: data.appId, installationId: data.installationId, privateKeyPem: data.privateKeyPem };
}

/** Proves the submitted App controls this live organization installation before sealing. */
export async function sealInstallation(
  ownerDid: string, slot: string, credential: OrgAppCredential,
): Promise<{ accountLogin: string | null; installationId: string }> {
  await assertConnectionNotRemoved(ownerDid, 'github', slot);
  const jwt = await mintAppJwt(credential);
  const response = await fetch(`https://api.github.com/app/installations/${credential.installationId}`, {
    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json',
      'User-Agent': 'imajin-github-connector', 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 200) throw new Error('github_installation_unavailable');
  const metadata = await response.json();
  if (String(metadata.id) !== credential.installationId || String(metadata.app_id) !== credential.appId
    || metadata.account?.type !== 'Organization' || metadata.suspended_at) {
    throw new Error('github_installation_unavailable');
  }
  await sealAndStoreV2(installationField(ownerDid, slot), JSON.stringify(credential));
  return { accountLogin: githubAccountLogin(metadata.account?.login), installationId: credential.installationId };
}

// Cache only short-lived tokens. Vault custody is checked BEFORE consulting this cache.
const tokens = new Map<string, { token: string; expiresAtMs: number }>();
const inflight = new Map<string, Promise<string>>();
export async function connectionInstallationToken(ownerDid: string, slot: string): Promise<string> {
  await assertConnectionNotRemoved(ownerDid, 'github', slot);
  const row = await readConnectorRegistration(ownerDid, 'github', slot);
  if (row?.status !== 'active' || row.revokedAt || row.orgSuspendedAt
    || (row.expiresAt && row.expiresAt.getTime() <= Date.now())
    || !row.loadedByDid || !row.loadedAt
    || row.sealedKeyField !== installationField(ownerDid, slot)) {
    throw new Error('github_installation_unavailable');
  }
  const raw = await loadAndUnseal(installationField(ownerDid, slot));
  if (!raw) throw new Error('github_installation_unavailable');
  const credential = installationCredential(JSON.parse(raw));
  if (!credential) throw new Error('github_installation_unavailable');
  const key = createHash('sha256').update(installationField(ownerDid, slot)).update(raw).digest('hex');
  const now = Date.now();
  for (const [id, cached] of tokens) if (cached.expiresAtMs <= now) tokens.delete(id);
  const cached = tokens.get(key);
  if (cached && cached.expiresAtMs - 300_000 > now) return cached.token;
  const pending = inflight.get(key);
  if (pending) return pending;
  const mint = mintInstallationToken(credential).then(minted => {
    if (typeof minted.token !== 'string' || !minted.token
      || !Number.isFinite(minted.expiresAtMs) || minted.expiresAtMs <= Date.now()) {
      throw new Error('github_installation_unavailable');
    }
    tokens.set(key, minted);
    return minted.token;
  }).finally(() => { inflight.delete(key); });
  inflight.set(key, mint);
  return mint;
}
