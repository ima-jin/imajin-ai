import { createPrivateKey, createPublicKey, createDecipheriv, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import console from 'node:console';
import { setTimeout } from 'node:timers';
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL, URL } from 'node:url';
import { identityPath, publicKeyDid, readIdentity } from './identity.mjs';

const X_PRIVATE_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X_PUBLIC_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const ED_PRIVATE_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function validateConfig(config) {
  const origin = new URL(config.kernelOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== config.kernelOrigin || origin.username || origin.password
    || !/^inst_[a-zA-Z0-9_-]{1,100}$/.test(config.instanceId)) throw new Error('Invalid public configuration');
  if (!config.stateDir || resolve(config.stateDir) !== config.stateDir
    || config.keypairPath !== undefined) throw new Error('Invalid private runner directory');
  return config;
}

export async function privateFile(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) {
    throw new Error('Unsafe runner file');
  }
}

export async function writePrivateFile(path, value) {
  const temp = `${path}.pending`;
  const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(value) + '\n'); await file.sync(); }
  finally { await file.close(); }
  // Atomic no-clobber publication: neither a symlink nor a pre-existing key can be overwritten.
  await link(temp, path);
  await unlink(temp);
}

function decryptGcm(blob, key) {
  const payload = Buffer.from(blob.encrypted, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(blob.nonce, 'base64'));
  decipher.setAuthTag(payload.subarray(0, 16));
  return Buffer.concat([decipher.update(payload.subarray(16)), decipher.final()]);
}

/** Same X25519/HKDF/AES-GCM wire grammar as vault-core; no package install on the box. */
export function openDelivery(delivery, boxPrivateKey, instanceId, agentDid) {
  if (delivery.instanceId !== instanceId || !agentDid || delivery.agentDid !== agentDid) throw new Error('Foreign instance delivery');
  const privateKey = createPrivateKey({ key: Buffer.concat([X_PRIVATE_PREFIX, Buffer.from(boxPrivateKey, 'hex')]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey({ key: Buffer.concat([X_PUBLIC_PREFIX, Buffer.from(delivery.senderPublicKey, 'hex')]), format: 'der', type: 'spki' });
  const shared = diffieHellman({ privateKey, publicKey });
  const wrappingKey = Buffer.from(hkdfSync('sha256', shared, 'imajin-vault', 'vault-delegation-v2', 32));
  const fieldKey = decryptGcm({ encrypted: delivery.wrappedKey.encryptedKey, nonce: delivery.wrappedKey.nonce }, wrappingKey);
  try {
    const seed = decryptGcm(delivery.sealed, fieldKey).toString('utf8');
    if (!/^[a-f0-9]{64}$/.test(seed)) throw new Error('Invalid agent key');
    const ed = createPrivateKey({ key: Buffer.concat([ED_PRIVATE_PREFIX, Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' });
    const derived = createPublicKey(ed).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    if (derived !== delivery.publicKey) throw new Error('Agent key mismatch');
    if (publicKeyDid(derived) !== agentDid) throw new Error('Agent DID mismatch');
    return { did: agentDid, privateKey: seed, publicKey: derived };
  } finally { fieldKey.fill(0); wrappingKey.fill(0); shared.fill(0); }
}

async function post(origin, path, body, transport) {
  const response = await transport(`${origin}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    redirect: 'error', signal: globalThis.AbortSignal.timeout(15_000),
  });
  if (response.status === 428) return null;
  if (!response.ok) throw new Error('Claim refused');
  return response.json();
}

async function waitForDelivery(config, state, transport, sleep) {
  if (Date.now() >= state.expiresAt) throw new Error('Claim expired');
  const delivery = await post(config.kernelOrigin, '/auth/api/agents/box-claims/exchange', {
    instanceId: config.instanceId, claimId: state.claimId, exchangeToken: state.exchangeToken,
  }, transport);
  if (delivery) return delivery;
  await sleep(5_000);
  return waitForDelivery(config, state, transport, sleep);
}

export async function runClaim(rawConfig, { transport = globalThis.fetch, print = console.log,
  sleep = ms => new Promise(done => setTimeout(done, ms)), loadIdentity = readIdentity } = {}) {
  const config = validateConfig(rawConfig);
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const dir = await lstat(config.stateDir);
  if (!dir.isDirectory() || dir.uid !== process.getuid()) throw new Error('Unsafe runner directory');
  await chmod(config.stateDir, 0o700);
  try { await privateFile(identityPath(config)); return await loadIdentity(config, privateFile); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const statePath = `${config.stateDir}/claim.json`;
  let state;
  try {
    await privateFile(statePath);
    state = JSON.parse(await readFile(statePath, 'utf8'));
    if (state.instanceId !== config.instanceId || state.kernelOrigin !== config.kernelOrigin) throw new Error('Claim configuration changed');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const keys = generateKeyPairSync('x25519');
    const boxPrivateKey = keys.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
    const boxPublicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const issued = await post(config.kernelOrigin, '/auth/api/agents/box-claims', { instanceId: config.instanceId, boxPublicKey }, transport);
    state = { ...issued, boxPrivateKey, instanceId: config.instanceId, kernelOrigin: config.kernelOrigin };
    await writePrivateFile(statePath, state);
  }
  if (!/^[A-F0-9]{12}$/.test(state.code)) throw new Error('Invalid claim code');
  print(`Approve box code ${state.code} on the agent card in ${config.kernelOrigin}/jin (10 minute expiry).`);
  const delivery = await waitForDelivery(config, state, transport, sleep);
  const identity = openDelivery(delivery, state.boxPrivateKey, config.instanceId, state.agentDid);
  print('Agent claim decrypted in memory; sealed-store installation pending.');
  return identity;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const config = JSON.parse(await readFile('/etc/imajin/box-claim.json', 'utf8'));
    const identity = await runClaim(config);
    const { runInstall } = await import('./install.mjs');
    await runInstall(config, { identity });
  }
  catch { console.error('Owner-box claim/install failed. Inspect signed instance steps; no key material was logged.'); process.exitCode = 1; }
}
