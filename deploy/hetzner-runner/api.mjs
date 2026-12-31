import { createPrivateKey, sign } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { REPOSITORY } from './config.mjs';

/** Fixed provider origins, no redirects, bounded requests, no provider diagnostics. */
export function jsonClient(origin, token, transport = globalThis.fetch) {
  return async (method, path, body, allowMissing = false) => {
    try {
      const response = await transport(`${origin}${path}`, {
        method, headers: {
          Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json',
          Accept: 'application/json', 'X-GitHub-Api-Version': '2022-11-28',
        }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error', signal: globalThis.AbortSignal.timeout(30_000),
      });
      if (allowMissing && response.status === 404) return null;
      if (!response.ok) throw new Error('Provider request refused');
      return response.status === 204 ? null : await response.json();
    } catch { throw new Error('Runner provider request unavailable'); }
  };
}

async function pages(request, path, key) {
  const result = [];
  for (let page = 1; page <= 100; page++) {
    const data = await request('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    if (!Array.isArray(data?.[key])) throw new Error('Invalid provider list');
    result.push(...data[key]);
    if (data[key].length < 100) return result;
  }
  throw new Error('Provider pagination limit reached');
}

export function createHetzner(token, transport) {
  const request = jsonClient('https://api.hetzner.cloud/v1', async () => token, transport);
  return {
    list: owner => {
      const selector = encodeURIComponent(`imajin-ci=ephemeral,owner=${owner}`);
      return pages(request, `/servers?label_selector=${selector}`, 'servers');
    },
    async price(config) {
      const { pricing } = await request('GET', '/pricing');
      const { server_types: types } = await request('GET', '/server_types');
      const type = types?.find(item => item.name === config.serverType);
      if (type?.architecture !== 'x86') throw new Error('An x86 Hetzner server type is required');
      const price = pricing?.server_types?.find(item => item.id === type.id)
        ?.prices?.find(item => item.location === config.location);
      const compute = Number(price?.price_hourly?.gross);
      const ipv4 = Number(pricing?.primary_ips?.find(item => item.type === 'ipv4')
        ?.prices?.find(item => item.location === config.location)?.price_hourly?.gross);
      if (pricing?.currency !== 'EUR' || !Number.isFinite(compute) || compute <= 0
        || !Number.isFinite(ipv4) || ipv4 < 0) throw new Error('EUR compute and IPv4 pricing required');
      const hourly = compute + ipv4;
      if (hourly > config.maxHourlyEur) throw new Error('Hourly spend ceiling exceeded');
      return hourly;
    },
    async create(body) {
      const result = await request('POST', '/servers', body);
      if (!Number.isSafeInteger(result?.server?.id) || result.server.id <= 0) throw new Error('Invalid server creation response');
      return result.server;
    },
    get: async id => (await request('GET', `/servers/${id}`)).server,
    async remove(id) {
      await request('DELETE', `/servers/${id}`, undefined, true);
      // DELETE is asynchronous: do not claim deletion/cost completion on acceptance.
      for (let attempt = 0; attempt < 30; attempt++) {
        if (await request('GET', `/servers/${id}`, undefined, true) === null) return;
        await new Promise(resolve => globalThis.setTimeout(resolve, 2000));
      }
      throw new Error('VM deletion not confirmed; retry reap or down');
    },
  };
}

export function createGitHub(config, appKey, ack, transport, now = Date.now) {
  let cached;
  let expiresAt = 0;
  const installationToken = async () => {
    if (cached && now() < expiresAt) return cached;
    const timestamp = Math.floor(now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: timestamp - 60, exp: timestamp + 540, iss: String(config.appId) })}`;
    let jwt;
    try {
      jwt = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), createPrivateKey(appKey)).toString('base64url')}`;
    } catch { ack.failed('invalid-app-key'); throw new Error('Vault App key unavailable'); }
    const app = jsonClient('https://api.github.com', async () => jwt, transport);
    let result;
    try {
      result = await app('POST', `/app/installations/${config.installationId}/access_tokens`, {
        repositories: ['imajin-ai'], permissions: { administration: 'write' },
      });
    } catch { ack.failed('app-token-refused'); throw new Error('GitHub App installation unavailable'); }
    if (typeof result?.token !== 'string' || !result.token || !Number.isFinite(Date.parse(result.expires_at))
      || Date.parse(result.expires_at) <= now() + 60_000) {
      ack.failed('invalid-app-token'); throw new Error('GitHub App token unavailable');
    }
    ack.used('installation-token-created');
    cached = result.token;
    expiresAt = Date.parse(result.expires_at) - 60_000;
    return cached;
  };
  const request = jsonClient('https://api.github.com', installationToken, transport);
  const base = `/repos/${REPOSITORY}/actions/runners`;
  return {
    async archive() {
      const downloads = await request('GET', `${base}/downloads`);
      const item = downloads.find(value => value.os === 'linux' && value.architecture === 'x64');
      if (!item) throw new Error('Runner archive unavailable');
      return { url: item.download_url, sha256: item.sha256_checksum };
    },
    list: () => pages(request, base, 'runners'),
    async jit(name) {
      const result = await request('POST', `${base}/generate-jitconfig`, {
        name, runner_group_id: 1, labels: ['self-hosted', 'Linux', 'X64', 'imajin-self-hosted', config.label],
        work_folder: '/srv/ci/work',
      });
      if (!Number.isSafeInteger(result?.runner?.id) || result.runner.id <= 0 || typeof result.encoded_jit_config !== 'string'
        || !result.encoded_jit_config) throw new Error('Invalid JIT response');
      return { id: result.runner.id, value: result.encoded_jit_config };
    },
    remove: id => request('DELETE', `${base}/${id}`, undefined, true),
  };
}
