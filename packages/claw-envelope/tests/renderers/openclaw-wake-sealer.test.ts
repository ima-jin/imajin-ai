import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { wakeHookSealer } from '../../src/renderers/openclaw-wake-sealer';

const purpose = 'openclaw-wake:did:imajin:staff';
const refId = 'IMAJIN_FAKE_WAKE_SECRET_REF';

async function execute(options: { url?: string; auth?: boolean; responses?: unknown[]; exit?: number; spawnError?: boolean; stdinError?: boolean; fetchError?: boolean } = {}) {
  const end = vi.fn();
  const child = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { end }) });
  const spawn = vi.fn(() => {
    queueMicrotask(() => {
      if (options.spawnError) child.emit('error', new Error('store unavailable'));
      else if (options.stdinError) child.stdin.emit('error', new Error('store refused'));
      else child.emit('close', options.exit ?? 0);
    });
    return child;
  });
  const responses = options.responses ?? [
    { grants: [{ grantId: 'vdg_fake_ref', purpose, status: 'active', expiresAt: null }] },
    { purpose, value: refId }, { ok: true },
  ];
  const fetch = vi.fn(async () => {
    if (options.fetchError) throw new Error('transport unavailable');
    const body = responses.shift();
    return { ok: body !== undefined, json: async () => body };
  });
  const process = { env: options.auth === false ? {} : { IMAJIN_AGENT_TOKEN: 'IMAJIN_FAKE_AGENT_SECRET_REF' }, exitCode: 0 };
  const error = vi.fn();
  const script = wakeHookSealer(options.url ?? 'https://kernel.test', purpose, refId)
    .replace("import { spawn } from 'node:child_process';", '');
  await runInNewContext(`(async () => { ${script} })()`, {
    spawn, fetch, process, console: { error }, URL, AbortSignal,
  });
  return { end, spawn, fetch, process, error };
}

describe('generated vault-to-store wake sealer', () => {
  it('uses authenticated grant discovery, stdin-only sealing and a deferred used ack', async () => {
    const result = await execute();
    expect(result.process.exitCode).toBe(0);
    expect(result.fetch).toHaveBeenNthCalledWith(1, expect.objectContaining({ pathname: '/api/vault/delegation/grants' }),
      expect.objectContaining({ method: 'GET', redirect: 'error' }));
    expect(result.fetch).toHaveBeenNthCalledWith(2, expect.objectContaining({ pathname: '/api/vault/delegation/grants/vdg_fake_ref/fetch' }),
      expect.objectContaining({ method: 'POST' }));
    expect(result.spawn).toHaveBeenCalledWith('openclaw', ['secrets', 'store', 'set', refId],
      expect.objectContaining({ stdio: ['pipe', 'ignore', 'ignore'], env: {} }));
    expect(result.end).toHaveBeenCalledWith(refId);
    expect(result.fetch).toHaveBeenNthCalledWith(3, expect.objectContaining({ pathname: '/api/vault/delegation/grants/vdg_fake_ref/ack' }),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ outcome: 'used' }) }));
    expect(result.error).not.toHaveBeenCalled();
  });

  it.each([{ auth: false }, { url: 'http://kernel.test' }, { fetchError: true }])('refuses missing auth, cleartext transport or fetch failure %#', async options => {
    const result = await execute(options);
    expect(result.process.exitCode).toBe(1);
    expect(result.spawn).not.toHaveBeenCalled();
  });

  it.each([
    [], [{ status: 'revoked', purpose }], [{ status: 'active', purpose: 'other' }],
    [{ status: 'active', purpose, expiresAt: '2000-01-01' }],
    [{ status: 'active', purpose }, { status: 'active', purpose }],
  ])('refuses absent, inactive, expired, foreign or ambiguous grants %#', async grants => {
    const result = await execute({ responses: [{ grants }] });
    expect(result.process.exitCode).toBe(1);
    expect(result.spawn).not.toHaveBeenCalled();
  });

  it.each([{ purpose: 'other', value: refId }, { purpose }, { purpose, value: {} }, { purpose, value: '' }])('refuses malformed fetched values %#', async body => {
    const result = await execute({ responses: [{ grants: [{ grantId: 'vdg_fake_ref', purpose, status: 'active' }] }, body] });
    expect(result.process.exitCode).toBe(1);
    expect(result.spawn).not.toHaveBeenCalled();
  });

  it.each([{ exit: 1 }, { spawnError: true }, { stdinError: true }])('does not acknowledge a rejected local seal %#', async options => {
    const result = await execute(options);
    expect(result.process.exitCode).toBe(1);
    expect(result.fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result.error.mock.calls)).not.toContain(refId);
  });
});
