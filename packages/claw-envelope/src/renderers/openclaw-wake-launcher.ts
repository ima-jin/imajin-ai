import type { openClawWakeReference } from '../openclaw-notifications';

/** Resolve only in memory; core supports env strings at hooks.token, not store refs. */
export function wakeGatewayLauncher(ref: ReturnType<typeof openClawWakeReference>): string {
  return `import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const ref = ${JSON.stringify(ref)};
const [cli, action] = process.argv.slice(2);
try {
  if (!cli || !isAbsolute(cli) || !['validate', 'run'].includes(action) || process.argv.length !== 4) {
    throw new Error('Expected absolute OpenClaw entrypoint and validate or run');
  }
  const require = createRequire(cli);
  const { resolveSecretRefValues } = await import(pathToFileURL(require.resolve('openclaw/plugin-sdk/secret-ref-runtime')).href);
  const values = await resolveSecretRefValues([ref], { config: {}, env: process.env });
  const value = values.get('store:default:' + ref.id);
  if (values.size !== 1 || typeof value !== 'string' || !value.trim()) {
    throw new Error('Wake store entry unavailable');
  }
  const env = { ...process.env, [ref.id]: value };
  delete env.IMAJIN_AGENT_TOKEN;
  delete env.IMAJIN_WAKE_HOOK_TOKEN;
  values.clear();
  const child = spawn(process.execPath, [cli, ...(action === 'validate' ? ['config', 'validate'] : ['gateway', 'run'])], {
    stdio: 'inherit', env,
  });
  delete env[ref.id];
  const forward = signal => child.kill(signal);
  const term = () => forward('SIGTERM');
  const int = () => forward('SIGINT');
  process.on('SIGTERM', term);
  process.on('SIGINT', int);
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143);
        resolve();
      });
    });
  } finally {
    process.removeListener('SIGTERM', term);
    process.removeListener('SIGINT', int);
  }
} catch {
  console.error('Wake gateway launch failed; check the sealed entry, OpenClaw installation and profile without printing credentials.');
  process.exitCode = 1;
}
`;
}
