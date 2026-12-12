import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const OPENCLAW_VERSION = '2026.11.6';
export const OPENCLAW_DIRECTORY = '/opt/imajin-runtime/node_modules/openclaw';
const FAILURE = 'Sealed runner identity unavailable';

export function runnerEnvironment(stateDir) {
  return {
    PATH: '/opt/imajin-runtime/node_modules/node/bin:/opt/imajin-runtime/node_modules/.bin:/usr/local/bin:/usr/bin:/bin', HOME: stateDir,
    OPENCLAW_STATE_DIR: join(stateDir, '.openclaw'),
    XDG_CONFIG_HOME: join(stateDir, '.config'), XDG_CACHE_HOME: join(stateDir, '.cache'),
    XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`,
  };
}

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

export function keypairReference(did) {
  return { source: 'store', provider: 'default',
    id: `IMAJIN_AGENT_${createHash('sha256').update(did).digest('hex').toUpperCase()}_KEYPAIR` };
}

export function validateKeypair(value, did) {
  try {
    const pair = typeof value === 'string' ? JSON.parse(value) : value;
    if (pair?.did !== did || !/^[a-f0-9]{64}$/.test(pair.privateKey)
      || !/^[a-f0-9]{64}$/.test(pair.publicKey) || publicKeyDid(pair.publicKey) !== did) throw new Error(FAILURE);
    const key = createPrivateKey({
      key: Buffer.from(`302e020100300506032b657004220420${pair.privateKey}`, 'hex'), format: 'der', type: 'pkcs8',
    });
    const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    if (publicKey !== pair.publicKey) throw new Error(FAILURE);
    return { pair, signer: { publicKey,
      sign: message => sign(null, Buffer.from(message), key).toString('hex') } };
  } catch { throw new Error(FAILURE); }
}

/** No shell, inherited credentials, diagnostic forwarding or secret argv/env. */
export function writeStoreValue(config, ref, value, directory = OPENCLAW_DIRECTORY, execute = execFile) {
  return new Promise((resolve, reject) => {
    const child = execute(process.execPath, [
      join(directory, 'openclaw.mjs'), 'secrets', 'store', 'set', ref.id,
      '--value-file', '-', '--kind', 'secret',
    ], { env: runnerEnvironment(config.stateDir), timeout: 120_000, maxBuffer: 64 * 1024 },
    error => error ? reject(new Error(FAILURE)) : resolve());
    child.stdin.on('error', () => reject(new Error(FAILURE)));
    child.stdin.end(value);
  });
}

export function createOpenClawStore(directory = OPENCLAW_DIRECTORY) {
  return {
    async prepare() {
      try {
        const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
        if (manifest.version !== OPENCLAW_VERSION) throw new Error(FAILURE);
        // Public SDK export used by the pinned plugin, not an internal store reader.
        await import(pathToFileURL(join(directory, 'dist/plugin-sdk/secret-ref-runtime.js')).href);
      } catch { throw new Error(FAILURE); }
    },
    write: (config, ref, value) => writeStoreValue(config, ref, value, directory),
    async resolve(config, ref) {
      try {
        const { resolveSecretRefValues } = await import(
          pathToFileURL(join(directory, 'dist/plugin-sdk/secret-ref-runtime.js')).href);
        const values = await resolveSecretRefValues([ref], { config: {}, env: runnerEnvironment(config.stateDir) });
        if (values.size !== 1) throw new Error(FAILURE);
        return values.get(`${ref.source}:${ref.provider}:${ref.id}`);
      } catch { throw new Error(FAILURE); }
    },
  };
}

export const openClawStore = createOpenClawStore();

export function claimedIdentity(config, pair, store = openClawStore) {
  const { signer } = validateKeypair(pair, pair.did);
  const { did, publicKey } = pair;
  const keypair = keypairReference(did);
  let persisted = false;
  return { did, publicKey, keypair, signer,
    async persist(publish) {
      if (persisted) return;
      try {
        await store.write(config, keypair, JSON.stringify(pair));
        const resolved = validateKeypair(await store.resolve(config, keypair), did);
        if (resolved.signer.publicKey !== signer.publicKey) throw new Error(FAILURE);
        await publish({ instanceId: config.instanceId, did, publicKey, keypair });
        // The store is now verified; discard the consumed claim's bootstrap credentials.
        await unlink(join(config.stateDir, 'claim.json')).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        persisted = true;
        pair = undefined;
      } catch { throw new Error(FAILURE); }
    },
  };
}

export async function storedIdentity(config, metadata, store = openClawStore) {
  try {
    if (metadata.instanceId !== config.instanceId || typeof metadata.did !== 'string'
      || JSON.stringify(metadata.keypair) !== JSON.stringify(keypairReference(metadata.did))) throw new Error(FAILURE);
    const { signer } = validateKeypair(await store.resolve(config, metadata.keypair), metadata.did);
    if (signer.publicKey !== metadata.publicKey) throw new Error(FAILURE);
    return { ...metadata, signer, persist: async () => {} };
  } catch { throw new Error(FAILURE); }
}
