#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { createPrivateKey, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createControlProxy, type ControlProxyConfig } from './control-proxy';

/** Read only the existing agent credential; never generate or persist another secret. */
export function loadControlSigner(path: string, agentDid: string) {
  const stat = statSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error('Agent keypair must be an owner-only file owned by the proxy user');
  }
  const keypair = JSON.parse(readFileSync(path, 'utf8'));
  if (keypair.did !== agentDid || typeof keypair.privateKey !== 'string' || !/^[a-f0-9]{64}$/i.test(keypair.privateKey)) {
    throw new Error('Agent keypair identity mismatch');
  }
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(keypair.privateKey, 'hex')]),
    format: 'der', type: 'pkcs8',
  });
  return (challenge: string) => sign(null, Buffer.from(challenge), key).toString('hex');
}

export function mainControlProxy(argv: string[]) {
  const configPath = '/etc/imajin/control-proxy.json';
  if (argv.length > 1 || (argv[0] !== undefined && argv[0] !== configPath)) {
    throw new Error('Only /etc/imajin/control-proxy.json is accepted');
  }
  return startControlProxy(configPath);
}

export function startControlProxy(path: string) {
  const config = JSON.parse(readFileSync(path, 'utf8')) as ControlProxyConfig & { keypairPath: string };
  const proxy = createControlProxy(config, { sign: loadControlSigner(config.keypairPath, config.agentDid) });
  proxy.server.on('error', () => { console.error('Control proxy listener unavailable'); process.exitCode = 1; });
  proxy.listen();
  process.once('SIGTERM', proxy.close);
  process.once('SIGINT', proxy.close);
  return proxy;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    mainControlProxy(process.argv.slice(2));
  } catch {
    console.error('Control proxy startup refused; check config and agent keypair permissions');
    process.exitCode = 1;
  }
}
