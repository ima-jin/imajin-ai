import { createPrivateKey, createPublicKey, createDecipheriv, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import console from 'node:console';
import { setTimeout } from 'node:timers';
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL, URL } from 'node:url';
import { claimedIdentity, keypairReference, openClawStore, publicKeyDid, storedIdentity, validateKeypair } from './identity.mjs';

const X_PRIVATE_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X_PUBLIC_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const ED_PRIVATE_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function validateConfig(config) {
  const origin = new URL(config.kernelOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== config.kernelOrigin || origin.username || origin.password
    || !/^inst_[a-zA-Z0-9_-]{1,100}$/.test(config.instanceId)) throw new Error('Invalid public configuration');
  if (!config.stateDir || resolve(config.stateDir) !== config.stateDir
    || dirname(config.stateDir) === config.stateDir || 'keypairPath' in config) throw new Error('Invalid private runner directory');
  return config;
}

async function publishClaimIdentity(config, metadata) {
  const path = `${config.stateDir}/identity.json`;
  const pending = `${path}.pending`;
  try { await privateFile(pending); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return writePrivateFile(path, metadata);
  }
  // Only finish an interrupted publication whose public metadata matches exactly.
  if (JSON.stringify(JSON.parse(await readFile(pending, 'utf8'))) !== JSON.stringify(metadata)) {
    throw new Error('Foreign pending identity metadata');
  }
  await link(pending, path);
  await unlink(pending);
}

async function recoverStoredClaim(config, state, store) {
  if (typeof state.agentDid !== 'string') return null;
  const keypair = keypairReference(state.agentDid);
  // A previous store write may have committed before verification/publication failed.
  let value;
  try { value = await store.resolve(config, keypair); }
  catch { return null; }
  if (value === undefined) return null;
  const { signer } = validateKeypair(value, state.agentDid);
  const metadata = { instanceId: config.instanceId, did: state.agentDid, publicKey: signer.publicKey, keypair };
  const identity = await storedIdentity(config, metadata, store);
  await publishClaimIdentity(config, metadata);
  await unlink(`${config.stateDir}/claim.json`);
  return identity;
}

async function sealClaim(config, pair, store) {
  const identity = claimedIdentity(config, pair, store);
  try {
    // Do not put a network poll or template selection between exchange and durability.
    await identity.persist(metadata => publishClaimIdentity(config, metadata));
    return identity;
  } catch {
    // Preserve ONLY the in-memory signer for the signed install failure report.
    return { ...identity, persist: async () => { throw new Error('Sealed runner identity unavailable'); } };
  }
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
  const bytes = openBoxSecret(delivery, boxPrivateKey);
  let seed;
  try { seed = bytes.toString('utf8'); } finally { bytes.fill(0); }
  if (!/^[a-f0-9]{64}$/.test(seed)) throw new Error('Invalid agent key');
  const ed = createPrivateKey({ key: Buffer.concat([ED_PRIVATE_PREFIX, Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' });
  const derived = createPublicKey(ed).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  if (derived !== delivery.publicKey || publicKeyDid(derived) !== agentDid) throw new Error('Agent key mismatch');
  return { did: agentDid, privateKey: seed, publicKey: derived };
}

export function openBoxSecret(delivery, boxPrivateKey) {
  const privateKey = createPrivateKey({ key: Buffer.concat([X_PRIVATE_PREFIX, Buffer.from(boxPrivateKey, 'hex')]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey({ key: Buffer.concat([X_PUBLIC_PREFIX, Buffer.from(delivery.senderPublicKey, 'hex')]), format: 'der', type: 'spki' });
  const shared = diffieHellman({ privateKey, publicKey });
  const wrappingKey = Buffer.from(hkdfSync('sha256', shared, 'imajin-vault', 'vault-delegation-v2', 32));
  const fieldKey = decryptGcm({ encrypted: delivery.wrappedKey.encryptedKey, nonce: delivery.wrappedKey.nonce }, wrappingKey);
  try {
    return decryptGcm(delivery.sealed, fieldKey);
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
  sleep = ms => new Promise(done => setTimeout(done, ms)), store = openClawStore } = {}) {
  const config = validateConfig(rawConfig);
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const dir = await lstat(config.stateDir);
  if (!dir.isDirectory() || dir.uid !== process.getuid()) throw new Error('Unsafe runner directory');
  await chmod(config.stateDir, 0o700);
  // Confirm tooling BEFORE requesting or consuming a one-time claim.
  await store.prepare();
  const identityPath = `${config.stateDir}/identity.json`;
  try {
    await privateFile(identityPath);
    const identity = await storedIdentity(config, JSON.parse(await readFile(identityPath, 'utf8')), store);
    await unlink(`${config.stateDir}/claim.json`).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    return identity;
  }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const statePath = `${config.stateDir}/claim.json`;
  let state;
  try {
    await privateFile(statePath);
    state = JSON.parse(await readFile(statePath, 'utf8'));
    if (state.instanceId !== config.instanceId || state.kernelOrigin !== config.kernelOrigin) throw new Error('Claim configuration changed');
    const recovered = await recoverStoredClaim(config, state, store);
    if (recovered) return recovered;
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
  // Only the install process receives the decrypted seed, never a file or template.
  const identity = await sealClaim(config, openDelivery(delivery, state.boxPrivateKey, config.instanceId, state.agentDid), store);
  if (delivery.tailnet) {
    try {
      const bytes = openBoxSecret(delivery.tailnet, state.boxPrivateKey);
      try { identity.tailnet = JSON.parse(bytes.toString('utf8')); }
      finally { bytes.fill(0); }
    } catch { /* The install signer reports a closed, signed tailnet failure. */ }
  }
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
