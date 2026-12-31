import { generateKeyPairSync } from 'node:crypto';
import { writeFile, readFile, unlink } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { publicKeyDid } from '../owner-box/identity.mjs';
import { crypto, boxRecipientContent, loadFromVault } from './wire';
import { consumeJit } from './consumer.mjs';

const ROOT = '/run/imajin-ci';

export async function guest(config, {
  transport = globalThis.fetch, pause = sleep, now = Date.now, publish = writeFile,
  read = readFile, remove = unlink, consume = consumeJit, loadVault = loadFromVault,
} = {}) {
  const until = now() + config.bootSeconds * 1000;
  const call = async (path, body) => {
    const response = await transport(`${config.authServiceUrl}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      redirect: 'error', signal: globalThis.AbortSignal.timeout(15_000),
    });
    if (response.status === 428) return null;
    if (!response.ok) throw new Error('Box claim refused');
    return response.json();
  };
  // Both private keys originate here and never leave this process.
  const pair = crypto.generateKeypair();
  const identity = { did: publicKeyDid(pair.publicKey), privateKey: pair.privateKey };
  const x = generateKeyPairSync('x25519');
  const boxPublicKey = x.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const recipient = { did: identity.did, publicKey: pair.publicKey,
    proof: crypto.signSync(boxRecipientContent(config.instanceId, boxPublicKey, identity.did, pair.publicKey), pair.privateKey) };
  const issued = await call('/api/agents/box-claims', { instanceId: config.instanceId, boxPublicKey, recipient });
  await publish(`${ROOT}/claim-public.json`, JSON.stringify({
    instanceId: config.instanceId, claimId: issued.claimId, code: issued.code,
    boxPublicKey, recipient,
  }), { mode: 0o600, flag: 'wx' });
  let exchanged = false;
  while (now() < until) {
    const result = await call('/api/agents/box-claims/exchange', {
      instanceId: config.instanceId, claimId: issued.claimId, exchangeToken: issued.exchangeToken,
    });
    if (result) {
      if (result.instanceId !== config.instanceId || result.recipientDid !== identity.did) throw new Error('Foreign claim receipt');
      exchanged = true; break;
    }
    await pause(2000);
  }
  if (!exchanged) throw new Error('Box claim expired');
  // CI claims return only a public receipt, never an instance signer or tailnet credential.
  await publish(`${ROOT}/claimed.json`, JSON.stringify({ did: identity.did, instanceId: config.instanceId }), { mode: 0o600, flag: 'wx' });
  let delivery;
  while (now() < until) {
    try { delivery = JSON.parse(await read(`${ROOT}/grant.json`, 'utf8')); break; }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('Invalid grant delivery'); }
    await pause(2000);
  }
  if (!delivery || delivery.recipientDid !== identity.did || delivery.instanceId !== config.instanceId
    || !Number.isFinite(delivery.expiresAt) || delivery.expiresAt <= now() || delivery.expiresAt > until) throw new Error('Foreign or expired JIT grant');
  await remove(`${ROOT}/grant.json`);
  const load = async params => {
    const credentials = await loadVault(params);
    await publish(`${ROOT}/fetched.json`, JSON.stringify({ fetched: true }), { mode: 0o600, flag: 'wx' });
    return credentials;
  };
  await consume({ identity, grantId: delivery.grantId, authServiceUrl: config.authServiceUrl }, load);
  await publish(`${ROOT}/completed.json`, JSON.stringify({ completed: true }), { mode: 0o600, flag: 'wx' });
}
