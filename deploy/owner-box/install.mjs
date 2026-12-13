import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { privateFile, validateConfig, writePrivateFile } from './runner.mjs';
import { installMessage, parseTemplate, validateSteps } from './install-contract.mjs';
import { openClawStore, runnerEnvironment, storedIdentity } from './identity.mjs';
import { reportTailnet, ensureTailnet } from './tailnet.mjs';
import { syncAuthorizedKeys } from './authorized-keys.mjs';
import { parseProfileSshKey } from './ssh-public-keys.mjs';
import { sshAccessRule, TAILNET_FAILURE } from './access-contract.mjs';

export { validateSteps } from './install-contract.mjs';

const execute = promisify(execFile);
const randomId = () => randomBytes(16).toString('hex');
const cleanEnvironment = runnerEnvironment;

/** Steps are intentionally serial: later steps must not run after any refusal. */
async function forEachSequential(items, action, index = 0) {
  if (index >= items.length) return;
  await action(items[index]);
  return forEachSequential(items, action, index + 1);
}

async function jsonRequest(config, path, body, transport) {
  const response = await transport(`${config.kernelOrigin}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error', signal: globalThis.AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error('Install request refused');
  return response.json();
}

export async function installIdentity(config, store = openClawStore) {
  const path = join(config.stateDir, 'identity.json');
  await privateFile(path);
  return storedIdentity(config, JSON.parse(await readFile(path, 'utf8')), store);
}

/** Existing app-token PoP contract; the short-lived bearer stays in memory/env only. */
async function gitToken(config, signer, did, transport) {
  const nonce = randomId();
  const timestamp = new Date().toISOString();
  const result = await jsonRequest(config, '/auth/api/apps/token', {
    appDid: did, principalDid: did, nonce, timestamp,
    signature: signer.sign(`${did}:${did}:${nonce}:${timestamp}`),
  }, transport);
  if (typeof result.token !== 'string' || !result.token) throw new Error('Git credential unavailable');
  return result.token;
}

export async function fetchTemplate(config, selected, signer, transport, exec = execute) {
  const template = parseTemplate(selected.template);
  const token = await gitToken(config, signer, selected.agentDid, transport);
  const checkout = await mkdtemp(join(config.stateDir, 'source-'));
  const env = { ...cleanEnvironment(config.stateDir), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
    GIT_CONFIG_KEY_1: 'http.extraHeader', GIT_CONFIG_VALUE_1: `X-Acting-For: ${selected.ownerDid}`,
    GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false' };
  const git = args => exec('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: checkout, env, timeout: 120_000, maxBuffer: 1024 * 1024 });
  await git(['init', '--quiet']);
  await git(['fetch', '--quiet', '--depth=1', '--no-tags', '--',
    `${config.kernelOrigin}/github/git/${template.repo}.git`, template.ref]);
  const head = await git(['rev-parse', 'FETCH_HEAD^{commit}']);
  if (head.stdout.trim() !== template.ref) throw new Error('Template ref mismatch');
  await git(['checkout', '--quiet', '--detach', template.ref]);
  return { checkout, directory: join(checkout, template.path) };
}

async function containedFile(root, path) {
  const actual = await realpath(path);
  if (!actual.startsWith(`${root}${sep}`)) throw new Error('Template path escapes checkout');
  return actual;
}

async function renderFiles(config, selected, directory, identity, declaration) {
  if (!Array.isArray(selected.files) || selected.files.length > 64) throw new Error('Invalid rendered envelope');
  await forEachSequential(selected.files, async file => {
    if (typeof file.relativePath !== 'string' || !/^(openclaw|envelope)\/[A-Za-z0-9_./-]+$/.test(file.relativePath)
      || file.relativePath.split('/').some(part => part === '.' || part === '..' || !part)
      || typeof file.content !== 'string' || file.content.length > 1024 * 1024) throw new Error('Unsafe envelope file');
    // Generic manual setup instructions describe legacy consumers, not this path.
    if (file.relativePath === 'openclaw/SETUP.md') return;
    let content = file.content;
    if (file.relativePath === 'openclaw/openclaw.json') {
      const rendered = JSON.parse(content);
      const plugin = rendered.plugins?.entries?.imajin?.config;
      if (!plugin?.agents?.main || plugin.agents.main.did !== selected.agentDid) throw new Error('Foreign rendered identity');
      delete plugin.keypairPath;
      plugin.agents.main.keypair = identity.keypair;
      content = JSON.stringify(rendered, null, 2) + '\n';
    }
    const path = join(directory, file.relativePath);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, content, { mode: 0o600, flag: 'wx' });
  });
  // A plugin SecretRef is the entire template-facing credential contract.
  await writePrivateFile(join(directory, 'instance.json'), {
    instanceId: config.instanceId, agentDid: selected.agentDid, ownerDid: selected.ownerDid,
    kernelOrigin: config.kernelOrigin, keypair: identity.keypair, stateDir: config.stateDir,
    steps: declaration.steps, stepDeclaration: declaration,
  });
}

async function marker(path) {
  try { await privateFile(path); return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Same signer, selection and step route as template observations. */
async function reportAccess(config, selected, identity, transport, joinTailnet, report) {
  await report('tailnet-join', 'started');
  let readiness;
  try {
    readiness = await reportTailnet(config, selected.tailnet, identity, transport, joinTailnet);
  } catch {
    await report('tailnet-join', 'failed', undefined, { code: TAILNET_FAILURE });
    await report('ssh-reachable', 'started');
    await report('ssh-reachable', 'failed', undefined, {
      verification: 'owner-confirmed', reachable: false, rule: sshAccessRule(selected.tailnet.tag),
    });
    throw new Error(TAILNET_FAILURE);
  }
  await report('tailnet-join', 'ok', undefined, { joined: true, tag: selected.tailnet.tag });
  await report('ssh-reachable', 'started');
  await report('ssh-reachable', readiness.ownerSshReachable ? 'ok' : 'failed', undefined, {
    verification: 'owner-confirmed', reachable: readiness.ownerSshReachable,
    ...(readiness.ownerSshReachable ? {} : { rule: sshAccessRule(selected.tailnet.tag) }),
  });
}

/** Run under the systemd/flock boundary; templates own deployment, not this runner. */
export async function runInstall(rawConfig, {
  transport = globalThis.fetch, fetchSource = fetchTemplate, exec = execute, getUid = process.getuid,
  identity: suppliedIdentity, store = openClawStore, joinTailnet = ensureTailnet,
} = {}) {
  const config = validateConfig(rawConfig);
  if (getUid() === 0) throw new Error('Install requires the non-root runner');
  const directory = await lstat(config.stateDir);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o777) !== 0o700) {
    throw new Error('Unsafe install directory');
  }
  const identity = suppliedIdentity ?? await installIdentity(config, store);
  const signer = identity.signer;
  const runId = randomId();
  let selected = { template: '', requestId: 'initial' };
  const report = async (step, status, steps, observation) => {
    const input = { instanceId: config.instanceId, template: selected.template, requestId: selected.requestId,
      runId, step, status, at: new Date().toISOString(), nonce: randomId(),
      ...(steps ? { steps } : {}), ...(observation ? { observation } : {}) };
    const signed = { ...input, signature: signer.sign(installMessage(input)) };
    const response = await jsonRequest(config, `/auth/api/agents/instances/${config.instanceId}/install/report`,
      signed, transport);
    return { response, signed };
  };
  selected = (await report('install', 'poll')).response;
  const markerPath = join(config.stateDir, 'installed.json');
  if (selected.instanceId !== config.instanceId || selected.publicKey !== signer.publicKey
    || typeof selected.agentDid !== 'string' || !/^did:imajin:[A-Za-z0-9]+$/.test(selected.agentDid)
    || selected.agentDid !== identity.did || selected.harness !== 'openclaw') throw new Error('Foreign or unsupported install');
  const installed = await marker(markerPath);
  const durableJoin = async (...args) => {
    await identity.persist(metadata => writePrivateFile(join(config.stateDir, 'identity.json'), metadata));
    return joinTailnet(...args);
  };
  if (installed?.template === selected.template && installed?.requestId === selected.requestId) {
    // Refresh the existing readiness provider, but never duplicate deployment events.
    if (selected.tailnet) await reportTailnet(config, selected.tailnet, identity, transport, durableJoin);
    return { changed: false };
  }
  if (selected.tailnet) await reportAccess(config, selected, identity, transport, durableJoin, report);
  let step = 'fetch';
  try {
    await report(step, 'started');
    await identity.persist(metadata => writePrivateFile(join(config.stateDir, 'identity.json'), metadata));
    parseTemplate(selected.template);
    const source = await fetchSource(config, selected, signer, transport);
    const root = await realpath(source.checkout);
    const manifestPath = await containedFile(root, join(source.directory, 'install.json'));
    const script = await containedFile(root, join(source.directory, 'install'));
    const steps = validateSteps(JSON.parse(await readFile(manifestPath, 'utf8')));
    const declaration = (await report(step, 'ok', steps)).signed;
    step = 'render';
    await report(step, 'started');
    const rendered = await mkdtemp(join(config.stateDir, 'rendered-'));
    await renderFiles(config, selected, rendered, identity, declaration);
    await report(step, 'ok');
    step = 'ssh-keys';
    await report(step, 'started');
    await syncAuthorizedKeys(config.stateDir, selected.sshPublicKeys);
    const fingerprints = [...new Set(selected.sshPublicKeys.map(key => parseProfileSshKey(key).fingerprint))]
      .sort((a, b) => a.localeCompare(b, 'en'));
    await report(step, 'ok', undefined, { keyCount: fingerprints.length, fingerprints });
    await forEachSequential(steps, async item => {
      step = item.name;
      await report(step, 'started');
      // Output is never inherited, persisted or returned: a script may accidentally print a secret.
      await exec('/bin/sh', [script, step], {
        cwd: source.directory, timeout: 600_000, maxBuffer: 64 * 1024,
        env: { ...cleanEnvironment(config.stateDir), IMAJIN_INSTALL_CONTEXT: join(rendered, 'instance.json'),
          IMAJIN_RENDERED_DIR: rendered },
      });
      await report(step, 'ok');
    });
    await report('install', 'deployed');
    const pending = `${markerPath}.${runId}`;
    await writePrivateFile(pending, { template: selected.template, requestId: selected.requestId });
    await rename(pending, markerPath);
    return { changed: true };
  } catch {
    await report(step, 'failed', undefined, step === 'ssh-keys' ? { code: 'SSH_KEYS_SYNC_FAILED' } : undefined);
    throw new Error('Template install failed');
  }
}
