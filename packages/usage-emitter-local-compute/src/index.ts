import { pathToFileURL } from 'node:url';
import { createAppServiceTokenProvider, loadAppSigningKey } from '@imajin/auth-client';
import { HOST_SERVICES, sourceFor, type Host } from './mapper';
import { flushOutbox, kernelRequest, Outbox, type TokenProvider } from './outbox';
import { createComputeProxy, ENDPOINTS } from './proxy';

export function readConfig(env: NodeJS.ProcessEnv) {
  const host = env.COMPUTE_HOST;
  if (host !== 'gx10' && host !== 'imajin-ml') throw new Error('COMPUTE_HOST must name a supported box');
  if (!env.IMAJIN_APP_DID?.startsWith('did:imajin:') || !env.USAGE_STATE_DIR) {
    throw new Error('Provisioned IMAJIN_APP_DID and USAGE_STATE_DIR are required');
  }
  const url = new URL(env.IMAJIN_KERNEL_URL ?? '');
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost'))) {
    throw new Error('Kernel must be an HTTPS origin (localhost HTTP is allowed for tests)');
  }
  return { host, appDid: env.IMAJIN_APP_DID, stateDir: env.USAGE_STATE_DIR, kernelUrl: url.origin } as const;
}

export async function registerEmitters(host: Host, kernelUrl: string, tokens: TokenProvider): Promise<void> {
  for (const service of HOST_SERVICES[host]) {
    const response = await kernelRequest(kernelUrl, tokens, '/usage/api/emitters', 'PUT', {
      source: sourceFor(host, service),
      reader: 'local-compute-response',
      keyField: 'external_id',
      cadence: '30s',
      config: { host, service, quantityBasis: 'native-response-or-request' },
    });
    await response.body?.cancel();
  }
}

export function summaryPath(args: string[]): string | undefined {
  if (!args.length) return undefined;
  const [flag, day] = args;
  if (args.length !== 2 || flag !== '--summary' || !/^\d{4}-\d{2}-\d{2}$/.test(day ?? '')
    || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) {
    throw new Error('Usage: --summary YYYY-MM-DD (UTC)');
  }
  return `/usage/api/summary?window=${day}..${day}`;
}

export async function main(args: string[] = []): Promise<void> {
  const summary = summaryPath(args);
  const config = readConfig(process.env);
  const key = await loadAppSigningKey({
    kernelUrl: config.kernelUrl, appDid: config.appDid, hostHint: config.host,
  });
  if (key.appDid !== config.appDid) throw new Error('Provisioned identity does not match this box service');
  const tokens = createAppServiceTokenProvider({ kernelUrl: config.kernelUrl, ...key });
  if (summary) {
    const response = await kernelRequest(config.kernelUrl, tokens, summary, 'GET', undefined);
    console.log(JSON.stringify(await response.json(), null, 2));
    return;
  }
  await registerEmitters(config.host, config.kernelUrl, tokens);
  const outbox = new Outbox(config.stateDir);
  const warn = () => console.error('local-compute: observation/delivery failed; inspect emitter health and retained outbox');
  for (const endpoint of ENDPOINTS[config.host]) {
    const server = createComputeProxy({ host: config.host, endpoint, append: (row) => outbox.append(row), warn });
    server.on('error', () => {
      console.error('local-compute: listener failed; exiting for supervisor restart');
      process.exit(1);
    });
    server.listen(endpoint.listenPort, '127.0.0.1');
  }
  let busy = false;
  async function flush() {
    if (busy) return;
    busy = true;
    try {
      await flushOutbox(outbox, config.kernelUrl, tokens);
    } catch {
      warn();
    } finally {
      busy = false;
    }
  }
  await flush();
  setInterval(() => { void flush(); }, 30_000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch {
    console.error('local-compute: startup failed; check provisioning and non-secret configuration');
    process.exitCode = 1;
  }
}
