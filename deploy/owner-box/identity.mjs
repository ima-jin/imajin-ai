import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const OPENCLAW_ROOT = '/opt/imajin-openclaw/lib/node_modules/openclaw';
export const NODE_BIN = '/opt/imajin-node/bin/node';
export const identityPath = config => join(config.stateDir, 'identity.json');
export const runtimeEnvironment = stateDir => ({
  PATH: '/opt/imajin-node/bin:/opt/imajin-openclaw/bin:/usr/local/bin:/usr/bin:/bin', HOME: stateDir,
  OPENCLAW_STATE_DIR: join(stateDir, '.openclaw'),
  XDG_CONFIG_HOME: join(stateDir, '.config'), XDG_CACHE_HOME: join(stateDir, '.cache'),
  XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`,
});

export function publicKeyDid(publicKey) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = BigInt(`0x${publicKey}`);
  let encoded = '';
  while (number > 0n) {
    encoded = alphabet[Number(number % 58n)] + encoded;
    number /= 58n;
  }
  return `did:imajin:${'1'.repeat((/^(?:00)*/.exec(publicKey)?.[0].length ?? 0) / 2)}${encoded}`;
}

/** Match the plugin's signer validation; diagnostics must never include input. */
export function identitySigner(pair) {
  if (!pair || !/^[a-f0-9]{64}$/.test(pair.privateKey) || !/^[a-f0-9]{64}$/.test(pair.publicKey)
    || pair.did !== publicKeyDid(pair.publicKey)) throw new Error('Identity unavailable');
  const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${pair.privateKey}`, 'hex'),
    format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  if (publicKey !== pair.publicKey) throw new Error('Identity unavailable');
  return { publicKey, sign: message => sign(null, Buffer.from(message), key).toString('hex') };
}

export function keypairReference(did) {
  return { source: 'store', provider: 'default',
    id: `IMAJIN_AGENT_${createHash('sha256').update(did).digest('hex').toUpperCase()}_KEYPAIR` };
}

/** The SDK used by the pinned plugin, not a store-file reader or CLI reveal. */
async function resolveReference(ref, env) {
  const { resolveSecretRefValues } = await import(`${OPENCLAW_ROOT}/dist/plugin-sdk/secret-ref-runtime.js`);
  const values = await resolveSecretRefValues([ref], { config: {}, env });
  if (values.size !== 1) throw new Error('Identity unavailable');
  const value = values.values().next().value;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/** Only stdin carries a value. All child output is discarded, including failures. */
export function writeStore(ref, pair, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE_BIN, [`${OPENCLAW_ROOT}/openclaw.mjs`,
      'secrets', 'store', 'set', ref.id, '--kind', 'secret', '--value-file', '-'],
    { env, stdio: ['pipe', 'ignore', 'ignore'], timeout: 120_000 });
    const fail = () => reject(new Error('Identity store unavailable'));
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('close', code => code === 0 ? resolve() : fail());
    child.stdin.end(JSON.stringify(pair));
  });
}

export async function resolveIdentity(config, ref, did, resolve = resolveReference) {
  try {
    if (ref?.source !== 'store' || ref.provider !== 'default' || ref.id !== keypairReference(did).id
      || Object.keys(ref).some(key => !['source', 'provider', 'id'].includes(key))) throw new Error();
    const pair = await resolve(ref, runtimeEnvironment(config.stateDir));
    if (pair.did !== did) throw new Error();
    identitySigner(pair);
    return pair;
  } catch { throw new Error('Identity store unavailable'); }
}

export async function sealIdentity(config, pair, { write = writeStore, resolve = resolveReference } = {}) {
  identitySigner(pair);
  const keypair = keypairReference(pair.did);
  try {
    await write(keypair, pair, runtimeEnvironment(config.stateDir));
    const resolved = await resolveIdentity(config, keypair, pair.did, resolve);
    if (resolved.publicKey !== pair.publicKey || resolved.privateKey !== pair.privateKey) throw new Error();
    return { did: pair.did, publicKey: pair.publicKey, keypair };
  } catch { throw new Error('Identity store unavailable'); }
}

export async function readIdentity(config, checkFile, resolve = resolveReference) {
  const path = identityPath(config);
  await checkFile(path);
  let metadata;
  try { metadata = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error('Identity store unavailable'); }
  const pair = await resolveIdentity(config, metadata.keypair, metadata.did, resolve);
  if (pair.publicKey !== metadata.publicKey) throw new Error('Identity store unavailable');
  return pair;
}
