import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { wakeGatewayLauncher } from '../../src/renderers/openclaw-wake-launcher';
import { openClawWakeReference } from '../../src/openclaw-notifications';

const ref = openClawWakeReference('did:imajin:staff');
const key = 'store:default:' + ref.id;
const cli = '/opt/openclaw/openclaw.mjs';

async function execute(options: {
  args?: string[]; values?: Map<string, unknown>; sdkError?: boolean;
  spawnError?: boolean; exit?: number | null; signal?: string; forward?: boolean;
} = {}) {
  const value = randomUUID();
  const values = options.values ?? new Map([[key, value]]);
  const resolveSecretRefValues = vi.fn(async () => {
    if (options.sdkError) throw new Error(value);
    return values;
  });
  const process = Object.assign(new EventEmitter(), {
    argv: ['/usr/bin/node', '/bundle/gateway-with-wake.mjs', ...(options.args ?? [cli, 'run'])],
    execPath: '/usr/bin/node', exitCode: 0,
    env: { OPENCLAW_STATE_DIR: '/profile', [ref.id]: 'ambient-not-authority',
      IMAJIN_AGENT_TOKEN: 'legacy-ref', IMAJIN_WAKE_HOOK_TOKEN: 'legacy-ref' },
  });
  const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
  const calls: unknown[][] = [];
  // Keep process/transport boundaries observable without loading the full host.
  const spawn = vi.fn((command, args, spawnOptions) => {
    calls.push([command, args, { ...spawnOptions, env: { ...spawnOptions.env } }]);
    queueMicrotask(() => {
      if (options.forward) process.emit('SIGTERM');
      if (options.spawnError) child.emit('error', new Error(value));
      else child.emit('exit', options.signal ? null : options.exit ?? 0, options.signal);
    });
    return child;
  });
  const error = vi.fn();
  const script = wakeGatewayLauncher(ref)
    .replace(/^import .+;\n/gm, '')
    .replace("await import(pathToFileURL(require.resolve('openclaw/plugin-sdk/secret-ref-runtime')).href)",
      'await loadSdk()');
  await runInNewContext(`(async () => { ${script} })()`, {
    spawn, createRequire: () => ({}), isAbsolute, pathToFileURL, process,
    loadSdk: async () => ({ resolveSecretRefValues }), console: { error },
  });
  return { value, values, process, child, calls, spawn, resolveSecretRefValues, error };
}

describe('sealed-store gateway launch adapter', () => {
  it.each(['run', 'validate'])('executes the rendered adapter against an installed SDK contract for %s', action => {
    const dir = mkdtempSync(join(tmpdir(), 'wake-launch-'));
    try {
      // No credential fixture: the stub resolves the public store ID itself.
      const installation = join(dir, 'openclaw');
      mkdirSync(installation);
      writeFileSync(join(installation, 'package.json'), JSON.stringify({
        name: 'openclaw', type: 'module',
        exports: { './plugin-sdk/secret-ref-runtime': './sdk.mjs' },
      }));
      writeFileSync(join(installation, 'sdk.mjs'), `
export async function resolveSecretRefValues([ref]) {
  return new Map([['store:default:' + ref.id, ref.id]]);
}`);
      const entrypoint = join(installation, 'openclaw.mjs');
      writeFileSync(entrypoint, `
const name = process.env.WAKE_REF_ID;
const action = process.env.WAKE_TEST_ACTION;
const expected = action === 'run' ? ['gateway', 'run'] : ['config', 'validate'];
process.exitCode = process.env[name] === name
  && !process.env.IMAJIN_AGENT_TOKEN && !process.env.IMAJIN_WAKE_HOOK_TOKEN
  && JSON.stringify(process.argv.slice(2)) === JSON.stringify(expected) ? 0 : 2;
`);
      const launcher = join(dir, 'gateway-with-wake.mjs');
      writeFileSync(launcher, wakeGatewayLauncher(ref));
      const result = spawnSync(globalThis.process.execPath, [launcher, entrypoint, action], {
        env: { ...globalThis.process.env, WAKE_REF_ID: ref.id, WAKE_TEST_ACTION: action,
          IMAJIN_AGENT_TOKEN: 'legacy-reference', IMAJIN_WAKE_HOOK_TOKEN: 'legacy-reference' },
        encoding: 'utf8', timeout: 10_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['run', 'validate'])('supplies only the same sealed entry to the child for %s', async action => {
    const result = await execute({ args: [cli, action] });
    expect(result.process.exitCode).toBe(0);
    expect(result.resolveSecretRefValues).toHaveBeenCalledWith([ref],
      expect.objectContaining({ config: {}, env: result.process.env }));
    expect(result.calls).toEqual([['/usr/bin/node',
      [cli, ...(action === 'run' ? ['gateway', 'run'] : ['config', 'validate'])],
      { stdio: 'inherit', env: { OPENCLAW_STATE_DIR: '/profile', [ref.id]: result.value } }]]);
    expect(result.process.env[ref.id]).toBe('ambient-not-authority');
    expect(result.values.size).toBe(0);
    expect(result.error).not.toHaveBeenCalled();
    expect(wakeGatewayLauncher(ref)).not.toContain(result.value);
    expect(JSON.stringify(result.calls[0].slice(0, 2))).not.toContain(result.value);
    expect(result.process.listenerCount('SIGTERM')).toBe(0);
  });

  it.each([[], ['relative.mjs', 'run'], [cli, 'restart'], [cli, 'run', 'extra']].map(args => ({ args })))(
    'refuses invalid entrypoint/action %# before resolution', async ({ args }) => {
      const result = await execute({ args });
      expect(result.process.exitCode).toBe(1);
      expect(result.resolveSecretRefValues).not.toHaveBeenCalled();
      expect(result.spawn).not.toHaveBeenCalled();
    });

  it.each([new Map(), new Map([[key, '']]), new Map([[key, ' ']]),
    new Map([[key, {}]]), new Map([['store:other:' + ref.id, 'reference-marker']]),
    new Map([[key, 'reference-marker'], ['other', 'reference-marker']])])(
    'refuses missing, malformed or mismatched store delivery %# without ambient fallback', async values => {
      const result = await execute({ values });
      expect(result.process.exitCode).toBe(1);
      expect(result.spawn).not.toHaveBeenCalled();
    });

  it.each([{ sdkError: true }, { spawnError: true }])('suppresses credential-bearing failures %#', async options => {
    const result = await execute(options);
    expect(result.process.exitCode).toBe(1);
    expect(JSON.stringify(result.error.mock.calls)).not.toContain(result.value);
  });

  it('forwards termination and propagates unsuccessful child exits', async () => {
    const result = await execute({ forward: true, signal: 'SIGTERM' });
    expect(result.child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(result.process.exitCode).toBe(143);
    expect((await execute({ exit: 2 })).process.exitCode).toBe(2);
    expect((await execute({ signal: 'SIGINT' })).process.exitCode).toBe(130);
  });
});
