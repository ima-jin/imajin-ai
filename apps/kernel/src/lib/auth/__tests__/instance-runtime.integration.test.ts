import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import { canonicalize, crypto, generateKeypair } from '@imajin/auth';
import type { ImajinMlHost, MlStartSpec } from '@imajin/claw-provisioner';

vi.setConfig({ hookTimeout: 30_000 });
const h = vi.hoisted(() => ({ db: null as unknown, register: vi.fn(), publish: vi.fn(), unavailable: false }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), get db() { return h.db; },
}));
vi.mock('@imajin/bus', () => ({ publish: h.publish, registerInstanceRuntime: h.register }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: vi.fn() }));
vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));
vi.mock('../agent-identity', () => ({ mintSealedAgentIdentity: vi.fn(), validateHandle: vi.fn() }));
vi.mock('@/src/lib/vault/sealing', async () => {
  const { crypto } = await import('@imajin/auth');
  return { getNodeSigningIdentity: () => {
    if (h.unavailable) throw new Error('signer unavailable');
    const privateKeyHex = process.env.AUTH_PRIVATE_KEY!;
    const senderPubkey = crypto.getPublicKey(privateKeyHex);
    return { privateKeyHex, senderPubkey, senderDid: `did:imajin:${senderPubkey.slice(0, 16)}` };
  } };
});
import { identities, attestations } from '@/src/db/schemas/auth';
import { prepareInstanceEvent } from '../instance-event-signing';
import { executeImajinMl, instanceRuntimeHistory, registerImajinMlRuntime } from '../instance-runtime';
import { getInstance } from '../instance-registry';
import { instanceEventProof, type InstanceEvent, type InstanceState } from '../instance-events';

const keys = generateKeypair();
const ORG = 'did:imajin:org';
const HUMAN = 'did:imajin:human';
let client: PGlite;
let database: ReturnType<typeof drizzle>;
let host: ImajinMlHost;
let containers: Map<string, MlStartSpec>;
let genesis: InstanceEvent;

function ddl(table: PgTable) {
  const config = getTableConfig(table);
  return `CREATE TABLE "${config.schema}"."${config.name}" (${config.columns.map(column =>
    `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(',')})`;
}
beforeAll(async () => {
  client = new PGlite();
  await client.waitReady;
  await client.exec(`CREATE SCHEMA auth; ${ddl(identities)}; ${ddl(attestations)}`);
  database = drizzle(client);
  h.db = database;
});
afterAll(async () => { await client.close(); });
beforeEach(async () => {
  vi.clearAllMocks();
  h.unavailable = false;
  vi.stubEnv('AUTH_PRIVATE_KEY', keys.privateKey);
  await client.exec('TRUNCATE auth.identities, auth.attestations');
  await database.insert(identities).values([
    { id: ORG, publicKey: 'org-public', scope: 'business', handle: 'business' },
    { id: HUMAN, publicKey: 'human-public', scope: 'actor', handle: 'personal' },
  ]);
  containers = new Map();
  host = {
    // Fictional values exercise forwarding; these are not #3114 findings.
    isolation: { nanoCpus: 1_000_000_000, memoryBytes: 536_870_912, egressPolicyId: 'test-egress', nestingPolicyId: 'test-nesting' },
    kernelBaseUrl: 'https://kernel.test',
    resolveTemplate: vi.fn(async () => ({
      intent: { scopes: [], busRoutes: [], brain: { placement: 'hosted', provider: 'fixture' }, purpose: 'Fixture policy' },
      delegationGrants: [],
    })),
    ensureOne: vi.fn(async spec => { containers.set(spec.name, spec); }),
    remove: vi.fn(async name => { containers.delete(name); }),
    exists: vi.fn(async name => containers.has(name)),
  };
  const prepared = await prepareInstanceEvent({
    eventId: 'created', instanceId: 'inst_runtime', ownerDid: ORG, actorDid: HUMAN,
    agentDid: 'did:imajin:agent', handle: 'business-jin', name: 'Fixture Jin',
    template: 'example-org/fictional-jin@main:templates/sample-jin', target: 'imajin-ml', harness: 'nanoclaw',
    sequence: 0, previousEventId: null, at: new Date().toISOString(),
    context_id: 'inst_runtime', context_type: 'agent.instance',
  }, 'created');
  await database.insert(attestations).values(prepared.row);
  genesis = prepared.event;
});
afterEach(() => { vi.unstubAllEnvs(); });

async function append(previous: InstanceEvent, state: InstanceState, patch: Record<string, unknown> = {}) {
  const payload = instanceEventProof(previous).unsigned.payload;
  const prepared = await prepareInstanceEvent({
    ...payload, eventId: `${state}-${payload.sequence + 1}`, sequence: payload.sequence + 1,
    previousEventId: payload.eventId, ...patch,
  }, state);
  await database.insert(attestations).values(prepared.row);
  return prepared.event;
}

it('records create/start/stop/restart/destroy outcomes, dedupes retries and leaves no container', async () => {
  await executeImajinMl(genesis, host);
  let event = genesis;
  for (const state of ['started', 'stopped', 'started', 'destroyed'] as const) {
    event = await append(event, state);
    await executeImajinMl(event, host);
    await executeImajinMl(event, host);
    expect(containers.size).toBe(state === 'started' ? 1 : 0);
  }
  expect(host.ensureOne).toHaveBeenCalledTimes(2);
  const result = await getInstance(ORG, genesis.payload.instanceId);
  expect(result.instance.state).toBe('destroyed');
  expect(result.events).toHaveLength(5); // Desired history has not changed shape.
  expect(result.runtimeEvents).toHaveLength(5);
  for (const row of result.runtimeEvents) {
    expect(row.type).toBe('instance.runtime.succeeded');
    expect(row.attestationStatus).toBeNull();
    expect(crypto.verifySync(row.signature, canonicalize({
      subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
      context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
    }), keys.publicKey)).toBe(true);
    expect(JSON.stringify(row)).not.toContain(keys.privateKey);
  }
});

it('ignores the sibling target before storage or side effects', async () => {
  const sibling = { ...genesis, payload: { ...genesis.payload, target: 'owner-box' as const } };
  await executeImajinMl(sibling, host);
  expect(await instanceRuntimeHistory(genesis.payload.instanceId)).toHaveLength(0);
  expect(host.ensureOne).not.toHaveBeenCalled();
});

it('reports start failure as a signed failure with no transport exception detail and permits retry', async () => {
  const event = await append(genesis, 'started');
  const diagnostic = crypto.generateKeypair().privateKey;
  vi.mocked(host.ensureOne).mockRejectedValueOnce(new Error(diagnostic));
  await executeImajinMl(event, host);
  const rows = await instanceRuntimeHistory(event.payload.instanceId);
  expect(rows).toHaveLength(1);
  expect(rows[0].type).toBe('instance.runtime.failed');
  expect(rows[0].payload).toMatchObject({ commandEventId: event.payload.eventId, code: 'runtime_action_failed' });
  expect(JSON.stringify(rows)).not.toContain(diagnostic);
  await executeImajinMl(event, host);
  expect(containers.size).toBe(1);
  expect(await instanceRuntimeHistory(event.payload.instanceId)).toHaveLength(2);
});

it.each(['started', 'stopped', 'destroyed'] as const)('records a signed unavailable outcome for %s with no configured backend', async state => {
  const event = await append(genesis, state);
  await executeImajinMl(event);
  expect((await instanceRuntimeHistory(event.payload.instanceId))[0]).toMatchObject({
    type: 'instance.runtime.failed', payload: { code: 'provisioning_unavailable', action: event.type },
  });
});

it('rejects unsigned/tampered commands and uncommitted signed commands', async () => {
  await expect(executeImajinMl({ ...genesis, subject: HUMAN }, host)).rejects.toThrow('Invalid instance signature');
  const signed = await prepareInstanceEvent({ ...instanceEventProof(genesis).unsigned.payload, eventId: 'uncommitted' }, 'created');
  await executeImajinMl(signed.event, host);
  expect(await instanceRuntimeHistory(genesis.payload.instanceId)).toHaveLength(0);
});

it('does not let delayed starts resurrect a stopped or destroyed instance', async () => {
  const start = await append(genesis, 'started');
  const stop = await append(start, 'stopped');
  await executeImajinMl(start, host);
  await executeImajinMl(stop, host);
  const destroy = await append(stop, 'destroyed');
  await executeImajinMl(destroy, host);
  await executeImajinMl(start, host);
  expect(host.ensureOne).not.toHaveBeenCalled();
  expect(containers.size).toBe(0);
});

it.each(['actor', 'community', 'family'])('refuses a %s owner rather than using the personal actor', async scope => {
  await database.update(identities).set({ scope }).where(eq(identities.id, ORG));
  await expect(executeImajinMl(genesis, host)).rejects.toMatchObject({ status: 403 });
  expect(await instanceRuntimeHistory(genesis.payload.instanceId)).toHaveLength(0);
});

it('requires signing availability before any host action', async () => {
  const event = await append(genesis, 'started');
  h.unavailable = true;
  await expect(executeImajinMl(event, host)).rejects.toThrow('signer unavailable');
  expect(host.ensureOne).not.toHaveBeenCalled();
});

it('refuses tampered runtime history on reads and before another execution', async () => {
  await executeImajinMl(genesis, host);
  const [row] = await instanceRuntimeHistory(genesis.payload.instanceId);
  await database.update(attestations).set({ signature: 'invalid' }).where(eq(attestations.id, row.id));
  await expect(getInstance(ORG, genesis.payload.instanceId)).rejects.toThrow('Invalid instance runtime history');
  await expect(executeImajinMl(genesis, host)).rejects.toThrow('Invalid instance runtime history');
});

it('registers the production fail-closed imajin-ml executor without claiming the owner-box target', async () => {
  registerImajinMlRuntime();
  expect(h.register).toHaveBeenCalledWith('imajin-ml', expect.any(Function));
  const event = await append(genesis, 'started');
  await h.register.mock.calls[0][1](event);
  expect((await instanceRuntimeHistory(event.payload.instanceId))[0].type).toBe('instance.runtime.failed');
});
