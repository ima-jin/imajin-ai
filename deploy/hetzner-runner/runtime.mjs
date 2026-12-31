import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { dirname, parse } from 'node:path';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { vaultLoad } from './consumer.mjs';
import { createGitHub, createHetzner } from './api.mjs';
import { controller } from './lifecycle.mjs';
import { kernelClient } from './kernel.mjs';
import { createDelivery } from './delivery.mjs';

export async function protectedPath(path, directory = false) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0
    || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error('Unsafe controller path');
  // A private leaf behind a writable/symlink ancestor is not protected.
  for (let parent = dirname(path); parent !== parse(parent).root; parent = dirname(parent)) {
    const ancestor = await lstat(parent);
    if (!ancestor.isDirectory() || ancestor.isSymbolicLink() || (ancestor.mode & 0o022) !== 0
      || ![0, process.getuid()].includes(ancestor.uid)) throw new Error('Unsafe controller parent');
  }
}

export async function readProtectedJson(path) {
  await protectedPath(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return JSON.parse(await file.readFile('utf8')); }
  catch { throw new Error('Invalid controller JSON'); }
  finally { await file.close(); }
}

function signer(identity) {
  try {
    if (!/^did:imajin:[A-Za-z0-9]+$/.test(identity.did) || !/^[a-f0-9]{64}$/.test(identity.privateKey)) throw new Error('Invalid identity');
    const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${identity.privateKey}`, 'hex'), format: 'der', type: 'pkcs8' });
    return { key, publicKey: createPublicKey(key) };
  } catch { throw new Error('Controller bootstrap identity unavailable'); }
}

export async function signedJournal(path, identity) {
  await protectedPath(dirname(path), true);
  const { key, publicKey } = signer(identity);
  const file = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try { await protectedPath(path); } catch (error) { await file.close(); throw error; }
  return {
    async append(event) {
      const payload = JSON.stringify({ domain: 'imajin.ci.hetzner.v1', issuer: identity.did, ...event });
      await file.write(`${JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), key).toString('hex') })}\n`);
      await file.sync();
    },
    async read() {
      const reader = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      let contents;
      try { contents = await reader.readFile({ encoding: 'utf8' }); }
      finally { await reader.close(); }
      try {
        return contents.split('\n').filter(Boolean).map(line => {
          const entry = JSON.parse(line);
          if (!verify(null, Buffer.from(entry.payload), publicKey, Buffer.from(entry.signature, 'hex'))) throw new Error('Invalid signature');
          const event = JSON.parse(entry.payload);
          if (event.domain !== 'imajin.ci.hetzner.v1' || event.issuer !== identity.did) throw new Error('Foreign audit entry');
          return event;
        });
      } catch { throw new Error('Runner journal verification failed'); }
    },
    close: () => file.close(),
  };
}

export async function loadControllerCredentials(config, identity, load = vaultLoad) {
  const credentials = await load({
    identity, authServiceUrl: config.authServiceUrl, purpose: 'ci.hetzner.controller',
    keys: [
      { key: 'HETZNER_TOKEN', resolveGrantByPurpose: config.vaultPurposes.cloud, onMissing: 'fail' },
      { key: 'GITHUB_APP_KEY', resolveGrantByPurpose: config.vaultPurposes.app, onMissing: 'fail' },
    ],
  });
  if (!credentials.values.HETZNER_TOKEN || !credentials.values.GITHUB_APP_KEY
    || !credentials.acks.HETZNER_TOKEN || !credentials.acks.GITHUB_APP_KEY) {
    Object.values(credentials.acks).forEach(ack => ack.discarded());
    throw new Error('Controller vault grants unavailable');
  }
  return credentials;
}

export async function runController(config, args, {
  read = readProtectedJson, load = loadControllerCredentials, journal = signedJournal, transport,
  makeDelivery = async deps => {
    const wire = await import('./dist/wire.mjs');
    return createDelivery(config, { ...deps, kernel: await kernelClient(config, deps.identity, wire, transport) });
  },
} = {}) {
  const identity = await read(config.bootstrapPath);
  const credentials = await load(config, identity);
  let audit;
  let delivery;
  let cloudUsed = false;
  const acknowledgeCloud = () => {
    if (!cloudUsed) { credentials.acks.HETZNER_TOKEN.used('hetzner-request-accepted'); cloudUsed = true; }
  };
  const cloudTransport = async (...params) => {
    const response = await (transport ?? globalThis.fetch)(...params);
    if (response.ok) acknowledgeCloud();
    else if (!cloudUsed && [401, 403].includes(response.status)) {
      credentials.acks.HETZNER_TOKEN.failed('hetzner-auth-refused');
      cloudUsed = true;
    }
    return response;
  };
  try {
    audit = await journal(config.statePath, identity);
    const cloud = createHetzner(credentials.values.HETZNER_TOKEN, cloudTransport);
    const github = createGitHub(config, credentials.values.GITHUB_APP_KEY, credentials.acks.GITHUB_APP_KEY, transport);
    delivery = await makeDelivery({ cloud, github, audit, identity });
    await delivery.authorize?.();
    const instance = controller(config, {
      cloud, github, audit, delivery,
    });
    return await instance[args.action](args.count);
  } finally {
    // SDK handles enforce exactly one outcome; remaining unconsumed grants are discarded.
    credentials.acks.HETZNER_TOKEN.discarded();
    credentials.acks.GITHUB_APP_KEY.discarded();
    delete credentials.values.HETZNER_TOKEN;
    delete credentials.values.GITHUB_APP_KEY;
    try { await delivery?.close?.(); }
    finally { await audit?.close(); }
  }
}
