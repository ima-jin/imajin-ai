import { spawn } from 'node:child_process';
import { BLOCKED } from './config.mjs';

/** No existing unattended ephemeral claim/delivery integration; never bypass it. */
export const boxDelivery = {
  assertReady() { throw new Error(BLOCKED); },
};

export async function vaultLoad(params) {
  const { loadFromVault } = await import('@imajin/auth');
  return loadFromVault(params);
}

/** Invoke under imajin-ci, after its own box claim; no shared key or kernel signer. */
export async function consumeJit({ identity, grantId, authServiceUrl }, load = vaultLoad, execute = executeJit) {
  if (!identity?.did || !identity.privateKey || !/^v?grant[_-][A-Za-z0-9_-]+$/.test(grantId)) {
    throw new Error('Claimed box identity and exact grant required');
  }
  const url = new URL(authServiceUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/auth') {
    throw new Error('HTTPS auth service required');
  }
  const credentials = await load({
    identity, authServiceUrl, grant: grantId, purpose: 'ci.hetzner.jit',
    keys: [{ key: 'JIT_CONFIG', onMissing: 'fail' }],
  });
  const ack = credentials.acks.JIT_CONFIG;
  try {
    const value = credentials.values.JIT_CONFIG;
    if (!value || !ack) throw new Error('JIT grant unavailable');
    await execute(value, () => ack.used('jit-listener-started'));
  } catch {
    ack?.failed('jit-listener-failed');
    throw new Error('JIT listener unavailable');
  } finally {
    delete credentials.values.JIT_CONFIG;
  }
}

/** GitHub CommandSettings removes ACTIONS_RUNNER_INPUT_* before launching jobs. */
export function executeJit(value, started, launch = spawn) {
  return new Promise((resolve, reject) => {
    const child = launch('/run/imajin-ci/runner/bin/Runner.Listener', ['run'], {
      cwd: '/run/imajin-ci/runner', stdio: 'ignore',
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/run/imajin-ci/runner',
        ACTIONS_RUNNER_INPUT_JITCONFIG: value },
    });
    child.once('spawn', started);
    child.once('error', () => reject(new Error('JIT listener unavailable')));
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('JIT listener unavailable')));
  });
}
