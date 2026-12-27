import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const h = vi.hoisted(() => ({ repair: vi.fn(), bootstrap: vi.fn(), end: vi.fn() }));
vi.mock('../../apps/kernel/src/lib/auth/node-genesis', () => ({ repairNodeGenesis: h.repair }));
vi.mock('../../apps/kernel/src/lib/auth/bootstrap-node', () => ({ bootstrapNodeIdentity: h.bootstrap }));
vi.mock('../../apps/kernel/src/db', () => ({ getClient: () => ({ end: h.end }) }));
import { runNodeGenesisCommand } from '../lib/node-genesis-command';

const originalArgv = process.argv;
const originalExit = process.exitCode;
let output;
let errors;
beforeEach(() => {
  vi.clearAllMocks();
  process.argv = ['node', 'mint-node-genesis.ts'];
  process.exitCode = 0;
  vi.stubEnv('DATABASE_URL', '');
  output = vi.spyOn(console, 'log').mockImplementation(() => {});
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExit;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(['created', 'exists'])('prints only public %s metadata and succeeds', async status => {
  h.repair.mockResolvedValue({ status, nodeDid: 'node', dfosDid: 'chain', headCid: 'head', ...(status === 'created' ? { relayAccepted: true } : {}) });
  await runNodeGenesisCommand('repair');
  expect(JSON.parse(output.mock.calls[0][0])).toMatchObject({ status, nodeDid: 'node', headCid: 'head' });
  expect(errors).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});
it('returns failure for retained genesis with unsuccessful delivery, not a successful mint claim', async () => {
  h.repair.mockResolvedValue({ status: 'created', relayAccepted: false });
  await runNodeGenesisCommand('repair');
  expect(process.exitCode).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining('Genesis retained'));
});
it('refuses any positional argument without invoking a writer', async () => {
  process.argv.push('--force');
  await runNodeGenesisCommand('repair');
  expect(process.exitCode).toBe(1);
  expect(h.repair).not.toHaveBeenCalled();
});
it('contains provider errors and shuts down the shared pool without printing sensitive diagnostics', async () => {
  const sensitive = randomBytes(32).toString('hex');
  h.repair.mockRejectedValue(new Error(sensitive));
  vi.stubEnv('DATABASE_URL', 'configured');
  await runNodeGenesisCommand('repair');
  expect(process.exitCode).toBe(1);
  expect(JSON.stringify([output.mock.calls, errors.mock.calls])).not.toContain(sensitive);
  expect(h.end).toHaveBeenCalledWith({ timeout: 5 });
});
it('runs bootstrap with explicit operator configuration, not a session identity', async () => {
  vi.stubEnv('NODE_NAME', 'Node');
  vi.stubEnv('NODE_OPERATOR_DID', 'did:imajin:operator');
  h.bootstrap.mockResolvedValue({ status: 'exists' });
  await runNodeGenesisCommand('bootstrap');
  expect(h.bootstrap).toHaveBeenCalledWith({ name: 'Node', operatorDid: 'did:imajin:operator' });
  expect(h.repair).not.toHaveBeenCalled();
});
it('contains shutdown failures', async () => {
  vi.stubEnv('DATABASE_URL', 'configured');
  h.repair.mockResolvedValue({ status: 'exists' });
  h.end.mockRejectedValueOnce(new Error('Unavailable'));
  await runNodeGenesisCommand('repair');
  expect(process.exitCode).toBe(1);
  expect(errors).toHaveBeenCalledWith('Node genesis database shutdown failed.');
});
it('documents the explicit environment/custody path, idempotency and post-merge operator checks', () => {
  const docs = readFileSync(new URL('../../docs/ops/dfos-relay-recovery.md', import.meta.url), 'utf8');
  expect(docs).toContain('--env-file=apps/kernel/.env.local');
  expect(docs).toContain('apps/kernel/dist/node-identity/mint-node-genesis.mjs');
  expect(docs).toContain('pnpm build:node-identity');
  expect(docs).toContain('vault.dev.json');
  expect(docs).toContain('scripts/bootstrap-node-identity.ts');
  expect(docs).toContain('status:"exists"');
  expect(docs).toContain('chain.emit.recovered');
  expect(docs).toContain('Post-merge verify');
  expect(docs).toContain('Production — separate operator authorization');
});
