/** Render executable code, never credential material. */
export function wakeHookSealer(kernelBaseUrl: string, purpose: string, storeId: string): string {
  return `import { spawn } from 'node:child_process';

const kernel = new URL(${JSON.stringify(kernelBaseUrl)});
const purpose = ${JSON.stringify(purpose)};
const storeId = ${JSON.stringify(storeId)};

async function request(path, method = 'GET', body) {
  const bearer = process.env.IMAJIN_AGENT_TOKEN;
  if (!bearer || kernel.protocol !== 'https:') throw new Error('Agent authentication and HTTPS are required');
  const response = await fetch(new URL(path, kernel), {
    method, redirect: 'error',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error('Vault delivery refused');
  return response.json();
}

try {
  const { grants } = await request('/api/vault/delegation/grants?purpose=' + encodeURIComponent(purpose));
  const matches = grants.filter(grant => grant.purpose === purpose && grant.status === 'active'
    && (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now()));
  if (matches.length !== 1) throw new Error('A unique active wake grant is required');
  const grantId = encodeURIComponent(matches[0].grantId);
  const result = await request('/api/vault/delegation/grants/' + grantId + '/fetch', 'POST');
  if (result.purpose !== purpose || typeof result.value !== 'string' || !result.value) {
    throw new Error('Invalid vault delivery');
  }
  await new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.IMAJIN_AGENT_TOKEN;
    const child = spawn('openclaw', ['secrets', 'store', 'set', storeId], {
      stdio: ['pipe', 'ignore', 'ignore'], env,
    });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error('Sealed store refused delivery')));
    child.stdin.end(result.value);
    result.value = undefined;
  });
  await request('/api/vault/delegation/grants/' + grantId + '/ack', 'POST', { outcome: 'used' });
} catch {
  console.error('Wake hook sealing failed; inspect grant status and the local sealed store without printing credentials.');
  process.exitCode = 1;
}
`;
}
