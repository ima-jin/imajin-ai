/**
 * Unit tests for the envelope provisioner orchestration lib (#1933).
 *
 * Mocks the three primitives `createProvision` composes (`mintAgentIdentity`,
 * `issueGrant`/`revokeGrant`, and the bus `publish`) rather than re-deriving
 * their own DB mocking depth (see `grants.test.ts` for that) — this file's
 * job is to pin the PIPELINE'S behavior: step-log legibility, idempotent
 * retry, and status transitions, not to re-test grants.ts or agent-identity.ts
 * themselves.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as clawEnvelope from '@imajin/claw-envelope';
import { staffConfig, staffWorkspace } from '../../../../../../packages/claw-envelope/tests/fixtures/staff-workspace';
type Row = Record<string, unknown>;
type Predicate = (row: Row) => boolean;

interface DescSpec { __desc: string }

const { store, identityStore, memberStore, MEMBERS_TABLE, AGENT_PROVISIONS_TABLE } = vi.hoisted(() => {
  const store = new Map<string, Record<string, unknown>>();
  const identityStore = new Map<string, Record<string, unknown>>();
  const memberStore = new Map<string, Record<string, unknown>>();
  const MEMBERS_TABLE = { identityDid: 'identityDid', memberDid: 'memberDid', removedAt: 'removedAt' };
  const AGENT_PROVISIONS_TABLE = {
    __table: 'agent_provisions',
    id: 'id', servingDid: 'servingDid', delegatorDid: 'delegatorDid', agentDid: 'agentDid',
    employeeDid: 'employeeDid', bindingStatus: 'bindingStatus', bindingVersion: 'bindingVersion',
    handle: 'handle', displayName: 'displayName', harness: 'harness', placement: 'placement',
    model: 'model', scopes: 'scopes', status: 'status', steps: 'steps',
    envelopeManifest: 'envelopeManifest', grantId: 'grantId', idempotencyKey: 'idempotencyKey',
    createdAt: 'createdAt', updatedAt: 'updatedAt', revokedAt: 'revokedAt',
  };
  return { store, identityStore, memberStore, MEMBERS_TABLE, AGENT_PROVISIONS_TABLE };
});

const { mintAgentIdentityMock, MintAgentIdentityErrorMock } = vi.hoisted(() => {
  const mintAgentIdentityMock = vi.fn();
  class MintAgentIdentityErrorMock extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }
  return { mintAgentIdentityMock, MintAgentIdentityErrorMock };
});

const { issueGrantMock, revokeGrantMock, listGrantsMock, resolveStaffMock } = vi.hoisted(() => ({
  issueGrantMock: vi.fn(),
  revokeGrantMock: vi.fn(),
  listGrantsMock: vi.fn(),
  resolveStaffMock: vi.fn(),
}));
vi.mock('../staff-template-source', () => ({ resolveStaffWorkspace: resolveStaffMock }));
const { prepareWakeMock } = vi.hoisted(() => ({ prepareWakeMock: vi.fn() }));
vi.mock('../provision-wake-hook', () => ({
  needsProvisionWakeHook: (row: Row) => row.harness === 'openclaw',
  prepareProvisionWakeHook: prepareWakeMock,
}));

const { publishMock } = vi.hoisted(() => ({ publishMock: vi.fn().mockResolvedValue(undefined) }));
const { revokeAgentMock } = vi.hoisted(() => ({ revokeAgentMock: vi.fn() }));
vi.mock('../agent-lifecycle', () => ({ revokeAgent: revokeAgentMock }));

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  const eq = (column: string, value: unknown): Predicate => (row) => row[column] === value;
  const and = (...preds: Predicate[]): Predicate => (row) => preds.every((p) => p(row));
  const desc = (column: string): DescSpec => ({ __desc: column });
  const isNull = (column: string): Predicate => row => row[column] == null;
  return { ...actual, eq, and, desc, isNull };
});

function sortByDesc(rows: Row[], spec?: DescSpec): Row[] {
  if (!spec) return rows;
  const { __desc: column } = spec;
  return [...rows].sort((a, b) => String(b[column]).localeCompare(String(a[column])));
}

function queryable(rows: Row[]) {
  const p = Promise.resolve(rows);
  return {
    then: p.then.bind(p),
    catch: p.catch.bind(p),
    finally: p.finally.bind(p),
    limit: (n: number) => Promise.resolve(rows.slice(0, n)),
    orderBy: (spec?: DescSpec) => Promise.resolve(sortByDesc(rows, spec)),
  };
}

vi.mock('@/src/db', () => ({
  db: {
    insert: () => ({
      values: (data: Row) => {
        store.set(String(data.id), { ...data });
        return Promise.resolve([]);
      },
    }),
    select: () => ({
      from: (table: unknown) => ({
        where: (predicate: Predicate) => queryable([...(table === AGENT_PROVISIONS_TABLE ? store
          : table === MEMBERS_TABLE ? memberStore : identityStore).values()].filter(predicate)),
      }),
    }),
    update: () => ({
      set: (patch: Row) => ({
        where: (predicate: Predicate) => {
          for (const [id, row] of store) {
            if (predicate(row)) store.set(id, { ...row, ...patch });
          }
          return Promise.resolve([]);
        },
      }),
    }),
  },
  agentProvisions: AGENT_PROVISIONS_TABLE,
  identities: { id: 'id', handle: 'handle', scope: 'scope', subtype: 'subtype', suspendedAt: 'suspendedAt' },
  identityMembers: MEMBERS_TABLE,
}));

vi.mock('@/src/lib/kernel/id', () => {
  let counter = 0;
  return { generateId: (prefix: string) => `${prefix}_${++counter}` };
});

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@imajin/logger', () => ({ createLogger: () => logger }));

vi.mock('@/src/lib/auth/agent-identity', async importOriginal => ({
  ...await importOriginal<typeof import('../agent-identity')>(),
  mintAgentIdentity: (...args: unknown[]) => mintAgentIdentityMock(...args),
  MintAgentIdentityError: MintAgentIdentityErrorMock,
}));

vi.mock('@/src/lib/auth/grants', () => ({
  listGrantsForAgent: listGrantsMock,
  issueGrant: (...args: unknown[]) => issueGrantMock(...args),
  revokeGrant: (...args: unknown[]) => revokeGrantMock(...args),
}));

vi.mock('@imajin/bus', () => ({ publish: (...args: unknown[]) => publishMock(...args) }));

import { createProvision as createProvisionResult, getProvision, revokeProvision, listProvisions, recordBootStatus, renderEnvelopeForRow, type CreateProvisionInput } from '../agent-provisioner';

// Existing pipeline assertions concern the persisted row; key handoff is
// deliberately tested separately from that record below.
async function createProvision(input: CreateProvisionInput) {
  return (await createProvisionResult(input)).provision;
}

const SERVING_DID = 'did:imajin:ryan';
const AGENT_DID = 'did:imajin:new-agent';

beforeEach(() => {
  store.clear();
  identityStore.clear();
  memberStore.clear();
  identityStore.set(SERVING_DID, { id: SERVING_DID, handle: 'ryan', scope: 'actor', subtype: 'human' });
  identityStore.set('did:imajin:someone-else', { id: 'did:imajin:someone-else', handle: 'other' });
  vi.clearAllMocks();
  listGrantsMock.mockResolvedValue([]);
  prepareWakeMock.mockResolvedValue({ grantId: 'vdg_fake_ref' });
  resolveStaffMock.mockResolvedValue(staffWorkspace);
  mintAgentIdentityMock.mockResolvedValue({
    did: AGENT_DID,
    handle: 'travel-agent-abc123',
    displayName: 'Travel Agent',
    keypair: { privateKey: crypto.randomUUID(), publicKey: crypto.randomUUID() },
    createdAt: new Date().toISOString(),
  });
  issueGrantMock.mockResolvedValue({ grant: { grantId: 'grant_1', agentDid: AGENT_DID, delegatorDid: SERVING_DID, capabilities: ['messages:write'], audience: { type: 'all' }, expiry: '', issuedAt: '', revokedAt: null, capabilityRevocations: [], onBehalfOf: [] } });
});

describe('explicit provision memory choice', () => {
  it.each([SERVING_DID, 'did:imajin:org'])('persists and re-renders only the choice for effective owner %s', async servingDid => {
      identityStore.set(servingDid, { id: servingDid, handle: 'memory-owner' });
      const memoryEmbeddings = { connector: 'openai', model: 'text-embedding-3-small' };
      const row = await createProvision({ servingDid, name: 'Memory Agent', harness: 'openclaw',
        placement: 'local', scopes: [], memoryEmbeddings });
      expect(row.model).toMatchObject({ memoryEmbeddings });
      const tree = await renderEnvelopeForRow(row);
      const document = JSON.parse(tree.files.find(file => file.relativePath === 'openclaw/openclaw.json')!.content);
      expect(document.memory.search.provider).toBe('imajin-memory');
      expect(document.plugins.entries.imajin.config.memoryEmbeddings.main).toEqual(memoryEmbeddings);
      expect(document.plugins.entries.imajin.config.agents.main.actAs).toBe(servingDid);
      expect(document.mcp.servers.imajin).toEqual({
        enabled: false, transport: 'streamable-http', url: 'https://mcp.imajin.ai/mcp',
      });
  });
  it.each([null, { connector: 'openai', model: 'auto' }])('refuses an invalid choice before minting %#', async memoryEmbeddings => {
    await expect(createProvision({ servingDid: SERVING_DID, name: 'Memory', harness: 'openclaw',
      placement: 'local', scopes: [], memoryEmbeddings })).rejects.toMatchObject({ status: 400 });
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
  });
  it('does not silently discard the choice for an unsupported harness', async () => {
    await expect(createProvision({ servingDid: SERVING_DID, name: 'Memory', harness: 'nanoclaw',
      placement: 'local', scopes: [], memoryEmbeddings: { connector: 'openai', model: 'embedding' } }))
      .rejects.toMatchObject({ status: 400 });
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
  });
});

describe('response-only local key handoff', () => {
  it.each(['nanoclaw', 'openclaw'] as const)('returns the %s key once, never through rows, bundles or events', async harness => {
    const input: CreateProvisionInput = {
      servingDid: SERVING_DID, name: 'Local', harness, placement: 'local',
      scopes: ['messages:write'], idempotencyKey: 'one-time',
    };
    const first = await createProvisionResult(input);
    const minted = await mintAgentIdentityMock.mock.results[0].value;
    expect(first.keypair).toEqual(minted.keypair);
    expect(first.provision).not.toHaveProperty('keypair');
    expect(await createProvisionResult(input)).toEqual({ provision: first.provision });
    expect(mintAgentIdentityMock).toHaveBeenCalledTimes(1);
    for (const value of [
      [...store.values()], await getProvision(first.provision.id), await listProvisions(SERVING_DID),
      await renderEnvelopeForRow(first.provision), publishMock.mock.calls,
      logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls,
    ]) {
      expect(JSON.stringify(value).includes(minted.keypair.privateKey)).toBe(false);
      expect(JSON.stringify(value)).not.toContain('"keypair"');
    }
  });

  it('never returns the hosted keypair', async () => {
    const result = await createProvisionResult({
      servingDid: SERVING_DID, name: 'Hosted', harness: 'openclaw', placement: 'hosted', scopes: [],
    });
    expect(result).not.toHaveProperty('keypair');
    expect(result.provision.status).toBe('awaiting_boot');
  });

  it('returns a minted local key even when grants fail, but not on replay', async () => {
    issueGrantMock.mockResolvedValueOnce({ error: 'Unavailable', status: 503 });
    const input: CreateProvisionInput = {
      servingDid: SERVING_DID, name: 'Partial', harness: 'openclaw', placement: 'local',
      scopes: ['messages:write'], idempotencyKey: 'partial',
    };
    const first = await createProvisionResult(input);
    expect(first.provision.status).toBe('failed');
    expect(first.keypair).toEqual((await mintAgentIdentityMock.mock.results[0].value).keypair);
    expect(await createProvisionResult(input)).toEqual({ provision: first.provision });
  });

  it('does not return a key when minting fails', async () => {
    mintAgentIdentityMock.mockRejectedValueOnce(new Error('Unavailable'));
    const result = await createProvisionResult({
      servingDid: SERVING_DID, name: 'No identity', harness: 'openclaw', placement: 'local', scopes: [],
    });
    expect(result).not.toHaveProperty('keypair');
    expect(result.provision.status).toBe('failed');
  });

  it('hands off a minted local key even when rendering fails, without persisting it', async () => {
    const render = vi.spyOn(clawEnvelope, 'renderOpenClaw').mockImplementationOnce(() => { throw new Error('Render unavailable'); });
    try {
      const input: CreateProvisionInput = {
        servingDid: SERVING_DID, name: 'Render failure', harness: 'openclaw', placement: 'local',
        scopes: [], idempotencyKey: 'render-failure',
      };
      const first = await createProvisionResult(input);
      expect(first.provision.status).toBe('failed');
      expect(first.keypair).toEqual((await mintAgentIdentityMock.mock.results[0].value).keypair);
      expect(await createProvisionResult(input)).toEqual({ provision: first.provision });
      expect(JSON.stringify([...store.values()]).includes(first.keypair!.privateKey)).toBe(false);
    } finally {
      render.mockRestore();
    }
  });
});

describe('createProvision — happy path', () => {
  it.each(['', 'ryan-jin-ryan-jin-x', 'another'])('rejects a nonconforming provision handle %s', async handle => {
    await expect(createProvision({
      servingDid: SERVING_DID, name: 'Anything', handle, harness: 'nanoclaw', placement: 'local', scopes: [],
    })).rejects.toMatchObject({ status: 400 });
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('returns 409 for a collision without generating an alternate handle', async () => {
    identityStore.set(AGENT_DID, { id: AGENT_DID, handle: 'ryan-jin' });
    await expect(createProvision({
      servingDid: SERVING_DID, name: 'Different name', harness: 'nanoclaw', placement: 'local', scopes: [],
    })).rejects.toMatchObject({ status: 409, message: 'handle taken, add a suffix' });
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('derives the base from the serving org, never the authenticating human or display name', async () => {
    identityStore.set('did:imajin:artifact', { id: 'did:imajin:artifact', handle: 'artifact' });
    const result = await createProvision({
      servingDid: 'did:imajin:artifact', actorDid: SERVING_DID,
      name: 'Travel Agent', harness: 'nanoclaw', placement: 'local', scopes: [],
    });
    expect(result.handle).toBe('artifact-jin');
    expect(mintAgentIdentityMock).toHaveBeenCalledWith(expect.objectContaining({
      actingDid: 'did:imajin:artifact', handle: 'artifact-jin', displayName: 'Travel Agent',
    }));
  });

  it('fails closed when the serving principal is missing', async () => {
    identityStore.clear();
    await expect(createProvision({
      servingDid: SERVING_DID, name: 'Anything', harness: 'nanoclaw', placement: 'local', scopes: [],
    })).rejects.toMatchObject({ status: 404, message: 'Serving identity not found' });
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
  });

  it('uses an explicit unprefixed handle for an owner without a handle, never a name-derived default', async () => {
    identityStore.set(SERVING_DID, { id: SERVING_DID, handle: null });
    const input = { servingDid: SERVING_DID, name: 'Free text!', harness: 'nanoclaw' as const, placement: 'local' as const, scopes: [] };
    await expect(createProvision(input)).rejects.toMatchObject({ status: 400, message: 'handle is required' });
    expect(await createProvision({ ...input, handle: 'custom-agent-jin' })).toMatchObject({ handle: 'custom-agent-jin', displayName: 'Free text!' });
  });

  it.each([undefined])('uses the owner default when the supplied handle is %j', async handle => {
    const result = await createProvision({ servingDid: SERVING_DID, name: 'Travel Agent', handle, harness: 'nanoclaw', placement: 'local', scopes: [] });
    expect(result.handle).toBe('ryan-jin');
  });

  it.each(['ryan-artifact-jin', 'ryan-jin-ryan-jin'])('passes the exact custom handle %s to minting', async handle => {
    const result = await createProvision({ servingDid: SERVING_DID, name: 'Artifact Jin', handle, harness: 'nanoclaw', placement: 'local', scopes: [] });
    expect(result.handle).toBe(handle);
    expect(result.displayName).toBe('Artifact Jin');
    expect(mintAgentIdentityMock).toHaveBeenCalledWith(expect.objectContaining({ handle, provisionId: result.id }));
  });

  it.each(['ab', 'a'.repeat(65), 'Bad Handle!', 123, null])('refuses invalid custom handle %j before mint', async handle => {
    await expect(createProvision({ servingDid: SERVING_DID, name: 'Agent', handle: handle as string, harness: 'nanoclaw', placement: 'local', scopes: [] })).rejects.toThrow();
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });
  it('mints identity, issues grants, renders the envelope, and emits the bus event', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID,
      name: 'Travel Agent',
      harness: 'nanoclaw',
      placement: 'hosted',
      scopes: ['messages:write'],
    });

    expect(mintAgentIdentityMock).toHaveBeenCalledTimes(1);
    expect(issueGrantMock).toHaveBeenCalledTimes(1);
    expect(provision.status).toBe('awaiting_boot');
    expect(provision.agentDid).toBe(AGENT_DID);
    expect(provision.grantId).toBe('grant_1');
    expect(provision.envelopeManifest).toBeTruthy();
    expect((provision.steps as unknown[]).map((s) => (s as { step: string }).step)).toEqual([
      'mint_identity', 'issue_grants', 'render_envelope',
    ]);
    expect(publishMock).toHaveBeenCalledWith('agent.provisioned', expect.objectContaining({
      payload: expect.objectContaining({ agentDid: AGENT_DID, servingDid: SERVING_DID, status: 'awaiting_boot' }),
    }));
  });

  it('renders local placements to envelope_rendered without awaiting_boot', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID,
      name: 'Local Agent',
      harness: 'nanoclaw',
      placement: 'local',
      scopes: [],
    });
    expect(provision.status).toBe('envelope_rendered');
    expect(issueGrantMock).not.toHaveBeenCalled();
  });

  it('rejects unknown scopes before minting any identity', async () => {
    await expect(
      createProvision({ servingDid: SERVING_DID, name: 'Bad Scopes', harness: 'nanoclaw', placement: 'local', scopes: ['not:a-real-scope'] }),
    ).rejects.toThrow(/Unknown grant capabilities/);
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
  });

  it('rejects an unsupported harness before creating any row', async () => {
    await expect(
      createProvision({ servingDid: SERVING_DID, name: 'X', harness: 'unsupported' as never, placement: 'local', scopes: [] }),
    ).rejects.toThrow(/harness must be one of/);
    expect(store.size).toBe(0);
  });

  it('rejects an unsupported placement before creating any row', async () => {
    await expect(
      createProvision({ servingDid: SERVING_DID, name: 'X', harness: 'nanoclaw', placement: 'unsupported' as never, scopes: [] }),
    ).rejects.toThrow(/placement must be one of/);
    expect(store.size).toBe(0);
  });

  it('rejects a missing or blank name before creating any row', async () => {
    await expect(
      createProvision({ servingDid: SERVING_DID, name: '', harness: 'nanoclaw', placement: 'local', scopes: [] }),
    ).rejects.toThrow('name is required');
    await expect(
      createProvision({ servingDid: SERVING_DID, name: '   ', harness: 'nanoclaw', placement: 'local', scopes: [] }),
    ).rejects.toThrow('name is required');
    expect(store.size).toBe(0);
  });
});

describe('listProvisions', () => {
  it('returns only the requesting servingDid\'s provisions, newest first', async () => {
    await createProvision({ servingDid: SERVING_DID, name: 'Mine 1', harness: 'nanoclaw', placement: 'local', scopes: [] });
    await createProvision({ servingDid: SERVING_DID, name: 'Mine 2', harness: 'nanoclaw', placement: 'local', scopes: [] });
    await createProvision({ servingDid: 'did:imajin:someone-else', name: 'Not Mine', harness: 'nanoclaw', placement: 'local', scopes: [] });

    const rows = await listProvisions(SERVING_DID);

    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.servingDid === SERVING_DID)).toBe(true);
  });
});

describe('createProvision — idempotent retry', () => {
  it('returns the same row for a repeated idempotencyKey without re-minting or re-granting', async () => {
    const first = await createProvision({
      servingDid: SERVING_DID, name: 'Idempotent Agent', harness: 'nanoclaw', placement: 'hosted',
      scopes: ['messages:write'], idempotencyKey: 'retry-key-1',
    });

    const second = await createProvision({
      servingDid: SERVING_DID, name: 'Idempotent Agent', harness: 'nanoclaw', placement: 'hosted',
      scopes: ['messages:write'], idempotencyKey: 'retry-key-1',
    });

    expect(second.id).toBe(first.id);
    expect(mintAgentIdentityMock).toHaveBeenCalledTimes(1);
    expect(issueGrantMock).toHaveBeenCalledTimes(1);
  });

  it('does not dedupe across different idempotency keys', async () => {
    const first = await createProvision({
      servingDid: SERVING_DID, name: 'A', harness: 'nanoclaw', placement: 'local', scopes: [], idempotencyKey: 'key-a',
    });
    const second = await createProvision({
      servingDid: SERVING_DID, name: 'A', harness: 'nanoclaw', placement: 'local', scopes: [], idempotencyKey: 'key-b',
    });
    expect(second.id).not.toBe(first.id);
    expect(mintAgentIdentityMock).toHaveBeenCalledTimes(2);
  });
});

describe('createProvision — partial-failure legibility', () => {
  it('returns 409 for a mint-time collision while retaining the failed provision record', async () => {
    mintAgentIdentityMock.mockRejectedValueOnce(new MintAgentIdentityErrorMock('Handle already taken', 409));

    await expect(createProvision({
      servingDid: SERVING_DID, name: 'Will Fail', harness: 'nanoclaw', placement: 'hosted', scopes: ['messages:write'],
    })).rejects.toMatchObject({ status: 409, message: 'handle taken, add a suffix' });

    const provision = [...store.values()][0];
    expect(provision.status).toBe('failed');
    expect(provision.agentDid).toBeFalsy();
    expect(issueGrantMock).not.toHaveBeenCalled();
    const steps = provision.steps as { step: string; status: string; error?: string }[];
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ step: 'mint_identity', status: 'error', error: 'Handle already taken' });
    expect(publishMock).not.toHaveBeenCalled();
  });

  it('records a generic (non-MintAgentIdentityError) mint failure using its plain message', async () => {
    mintAgentIdentityMock.mockRejectedValueOnce(new Error('db unreachable'));

    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'Generic Failure', harness: 'nanoclaw', placement: 'hosted', scopes: [],
    });

    expect(provision.status).toBe('failed');
    const steps = provision.steps as { step: string; status: string; error?: string }[];
    expect(steps[0]).toMatchObject({ step: 'mint_identity', status: 'error', error: 'db unreachable' });
  });

  it('keeps the base handle independent of a display name with no slug-safe characters', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: '!!!', harness: 'nanoclaw', placement: 'local', scopes: [],
    });

    expect(provision.handle).toBe('ryan-jin');
    expect(provision.displayName).toBe('!!!');
  });

  it('never turns display-name punctuation into a handle suffix', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: '--Foo Bar!!--', harness: 'nanoclaw', placement: 'local', scopes: [],
    });

    expect(provision.handle).toBe('ryan-jin');
    expect(provision.displayName).toBe('--Foo Bar!!--');
  });

  it('leaves a legible failed row when grant issuance fails after identity mint succeeds, and does not re-mint on a later call with the same key', async () => {
    issueGrantMock.mockResolvedValueOnce({ error: 'Unknown capabilities: bogus', status: 400 });

    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'Grant Fails', harness: 'nanoclaw', placement: 'hosted',
      scopes: ['messages:write'], idempotencyKey: 'grant-fail-key',
    });

    expect(provision.status).toBe('failed');
    expect(provision.agentDid).toBe(AGENT_DID);
    const steps = provision.steps as { step: string; status: string }[];
    expect(steps.map((s) => s.step)).toEqual(['mint_identity', 'issue_grants']);
    expect(steps[1].status).toBe('error');

    // Retry with the same idempotency key must not re-mint identity or re-issue grants.
    const retried = await createProvision({
      servingDid: SERVING_DID, name: 'Grant Fails', harness: 'nanoclaw', placement: 'hosted',
      scopes: ['messages:write'], idempotencyKey: 'grant-fail-key',
    });
    expect(retried.id).toBe(provision.id);
    expect(mintAgentIdentityMock).toHaveBeenCalledTimes(1);
  });

  it('successfully provisions an openclaw-harness agent through mint, grants, and render (imajin-ai#2186)', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'OpenClaw Agent', harness: 'openclaw', placement: 'hosted', scopes: [],
    });

    expect(provision.status).toBe('awaiting_boot');
    expect(provision.agentDid).toBe(AGENT_DID);
    const steps = provision.steps as { step: string; status: string; error?: string }[];
    expect(steps.map((s) => s.step)).toEqual(['mint_identity', 'issue_grants', 'render_envelope']);
    expect(steps.every((s) => s.status === 'ok')).toBe(true);
    expect(provision.envelopeManifest).toBeTruthy();
    expect(publishMock).toHaveBeenCalledWith('agent.provisioned', expect.objectContaining({
      payload: expect.objectContaining({ agentDid: AGENT_DID, servingDid: SERVING_DID, harness: 'openclaw', status: 'awaiting_boot' }),
    }));
  });
});

describe('revokeProvision', () => {
  it('routes identity-backed revocation through the shared lifecycle with the human actor', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'To Revoke', harness: 'nanoclaw', placement: 'hosted', scopes: ['messages:write'],
    });
    revokeGrantMock.mockResolvedValue({ revoked: true });

    const result = await revokeProvision(provision.id, SERVING_DID, 'did:imajin:operator');
    expect(result).toEqual({ revoked: true });
    expect(revokeAgentMock).toHaveBeenCalledWith(AGENT_DID, SERVING_DID, 'did:imajin:operator');
    expect(revokeGrantMock).not.toHaveBeenCalled();
  });

  it('returns 403 when the requester is not the owning DID', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'Not Yours', harness: 'nanoclaw', placement: 'local', scopes: [],
    });

    const result = await revokeProvision(provision.id, 'did:imajin:someone-else');
    expect(result).toEqual({ error: 'Only the owning DID may revoke this provision', status: 403 });
    expect(revokeAgentMock).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown provision id', async () => {
    const result = await revokeProvision('prov_does_not_exist', SERVING_DID);
    expect(result).toEqual({ error: 'Provision not found', status: 404 });
  });

  it('reconciles already-revoked legacy provisions through the shared idempotent lifecycle', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'Already Revoked', harness: 'nanoclaw', placement: 'hosted', scopes: ['messages:write'],
    });
    revokeGrantMock.mockResolvedValue({ revoked: true });
    store.set(provision.id, { ...store.get(provision.id), status: 'revoked' });

    const result = await revokeProvision(provision.id, SERVING_DID);

    expect(result).toEqual({ revoked: true });
    expect(revokeAgentMock).toHaveBeenCalledWith(AGENT_DID, SERVING_DID, undefined);
    expect(revokeGrantMock).not.toHaveBeenCalled();
  });

  it('propagates lifecycle failure rather than reporting successful revocation', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'Grant Revoke Fails', harness: 'nanoclaw', placement: 'hosted', scopes: ['messages:write'],
    });
    revokeAgentMock.mockRejectedValueOnce(new Error('Lifecycle unavailable'));
    await expect(revokeProvision(provision.id, SERVING_DID)).rejects.toThrow('Lifecycle unavailable');
    const reloaded = await getProvision(provision.id);
    expect(reloaded?.status).toBe('awaiting_boot');
  });

  it('revokes a provision that never minted an identity without calling the identity lifecycle', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'No Grant', harness: 'nanoclaw', placement: 'local', scopes: [],
    });

    store.set(provision.id, { ...store.get(provision.id), agentDid: null });
    const result = await revokeProvision(provision.id, SERVING_DID);

    expect(result).toEqual({ revoked: true });
    expect(revokeGrantMock).not.toHaveBeenCalled();
    expect(revokeAgentMock).not.toHaveBeenCalled();
    expect((await getProvision(provision.id))?.status).toBe('revoked');
  });
});

describe('recordBootStatus', () => {
  it('returns null for an unknown provision id', async () => {
    const result = await recordBootStatus('prov_does_not_exist', 'booted');
    expect(result).toBeNull();
  });

  it('appends an ok boot step and sets status to booted', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'Boots Fine', harness: 'nanoclaw', placement: 'hosted', scopes: [],
    });

    const updated = await recordBootStatus(provision.id, 'booted');

    expect(updated?.status).toBe('booted');
    const steps = updated?.steps as { step: string; status: string }[];
    expect(steps[steps.length - 1]).toMatchObject({ step: 'boot', status: 'ok' });
  });

  it('appends an error boot step with detail and sets status to failed', async () => {
    const provision = await createProvision({
      servingDid: SERVING_DID, name: 'Boot Fails', harness: 'nanoclaw', placement: 'hosted', scopes: [],
    });

    const updated = await recordBootStatus(provision.id, 'failed', 'container crashed');

    expect(updated?.status).toBe('failed');
    const steps = updated?.steps as { step: string; status: string; error?: string }[];
    expect(steps[steps.length - 1]).toMatchObject({ step: 'boot', status: 'error', error: 'container crashed' });
  });
});

describe('renderEnvelopeForRow', () => {
  it('fails provision verification when a renderer omits wsNotifications', async () => {
    const render = vi.spyOn(clawEnvelope, 'renderOpenClaw').mockReturnValueOnce({
      harness: 'openclaw', files: [{ relativePath: 'openclaw/openclaw.json', content: '{}' }], manualSteps: [],
    });
    try {
      const provision = await createProvision({ servingDid: SERVING_DID, name: 'Missing wake',
        harness: 'openclaw', placement: 'local', scopes: [] });
      expect(provision.status).toBe('failed');
      expect(provision.steps.at(-1)).toMatchObject({ step: 'render_envelope', status: 'error' });
      expect(publishMock).not.toHaveBeenCalled();
    } finally { render.mockRestore(); }
  });

  it('fails closed on vault preparation without persisting vault error details', async () => {
    prepareWakeMock.mockRejectedValueOnce(new Error('vault failure detail'));
    const provision = await createProvision({ servingDid: SERVING_DID, name: 'Vault unavailable',
      harness: 'openclaw', placement: 'local', scopes: [] });
    expect(provision.status).toBe('failed');
    expect(JSON.stringify(provision)).not.toContain('vault failure detail');
    expect(provision.steps.at(-1)?.error).toBe('Unable to prepare sealed wake hook');
  });

  it.each([SERVING_DID, 'did:imajin:org'])('renders with the stored pin and fresh grants only for owner %s', async servingDid => {
    identityStore.set(servingDid, { id: servingDid, handle: 'owner' });
    const provision = await createProvision({
      servingDid, name: 'Provision Name', harness: 'openclaw', placement: 'local',
      scopes: ['messages:write'], workspace: staffConfig,
    });
    expect(provision.model).toMatchObject({ workspace: staffConfig });
    expect(resolveStaffMock).toHaveBeenCalledWith(servingDid, 'Provision Name', staffConfig);
    const live = { grantId: 'grant_live', agentDid: AGENT_DID, delegatorDid: servingDid,
      capabilities: ['messages:read'], status: 'active', revokedAt: null,
      expiresAt: new Date(Date.now() + 60000).toISOString() };
    listGrantsMock.mockResolvedValue([
      live,
      { ...live, grantId: 'grant_foreign', delegatorDid: 'did:imajin:foreign' },
      { ...live, grantId: 'grant_other_agent', agentDid: 'did:imajin:other' },
      { ...live, grantId: 'grant_expired', expiresAt: '2020-01-01' },
      { ...live, grantId: 'grant_revoked', status: 'revoked' },
      { ...live, grantId: 'grant_revoked_at', revokedAt: '2020-01-01' },
    ]);
    const rendered = await renderEnvelopeForRow(provision);
    const user = rendered.files.find(file => file.relativePath === 'openclaw/USER.md')!.content;
    expect(user).toContain('grant_live');
    expect(user).not.toMatch(/grant_(foreign|other_agent|expired|revoked)|grant_1|messages:write|filled in after issuance/);
    listGrantsMock.mockResolvedValue([]);
    const next = await renderEnvelopeForRow(provision);
    expect(next.files.find(file => file.relativePath === 'openclaw/USER.md')!.content).not.toContain('grant_live');
    listGrantsMock.mockRejectedValueOnce(new Error('Grant store unavailable'));
    await expect(renderEnvelopeForRow(provision)).rejects.toThrow('Grant store unavailable');
  });

  it('rejects invalid config and unsupported staff harness before minting or writing', async () => {
    const input: CreateProvisionInput = {
      servingDid: SERVING_DID, name: 'Staff', harness: 'openclaw', placement: 'local', scopes: [],
      workspace: { ...staffConfig, source: { ...staffConfig.source, commit: 'main' } },
    };
    await expect(createProvision(input)).rejects.toThrow('full commit SHA');
    await expect(createProvision({ ...input, harness: 'nanoclaw', workspace: staffConfig })).rejects.toThrow('requires OpenClaw');
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });
  it('throws a 409 ProvisionError when the row has no agent identity yet', async () => {
    await expect(
      renderEnvelopeForRow({
        harness: 'nanoclaw',
        agentDid: null,
        servingDid: SERVING_DID,
        handle: 'no-agent-yet',
        scopes: [],
        model: { provider: 'anthropic:claude', via: 'kernel-passthrough' },
      } as never),
    ).rejects.toThrow('Provision has no agent identity yet');
  });

  it('renders an openclaw harness successfully', async () => {
    const rendered = await renderEnvelopeForRow({
      harness: 'openclaw',
      agentDid: AGENT_DID,
      servingDid: SERVING_DID,
      handle: 'openclaw-agent',
      scopes: [],
      model: { provider: 'anthropic:claude', via: 'kernel-passthrough' },
    } as never);
    expect(rendered.harness).toBe('openclaw');
    expect(rendered.files.some((f) => f.relativePath === 'openclaw/openclaw.json')).toBe(true);
  });

  it('throws a 501 ProvisionError for a harness outside the supported set', async () => {
    await expect(
      renderEnvelopeForRow({
        harness: 'agent-zero',
        agentDid: AGENT_DID,
        servingDid: SERVING_DID,
        handle: 'stub-harness',
        scopes: [],
        model: { provider: 'anthropic:claude', via: 'kernel-passthrough' },
      } as never),
    ).rejects.toThrow(/not yet implemented/);
  });
});

describe('organization employee binding', () => {
  const orgDid = 'did:imajin:employer';
  const input: CreateProvisionInput = {
    servingDid: orgDid, actorDid: SERVING_DID, name: 'Employee Jin',
    harness: 'openclaw', placement: 'local', scopes: [], idempotencyKey: 'employee-once',
  };
  function employeeFixture(scope = 'business') {
    identityStore.set(orgDid, { id: orgDid, handle: 'employer', scope });
    memberStore.set('employee', { identityDid: orgDid, memberDid: SERVING_DID, role: 'member', removedAt: null });
  }
  it.each(['business', 'community', 'family'])('binds the caller, not the serving %s org, and preserves the binding on replay', async scope => {
    employeeFixture(scope);
    const row = await createProvision(input);
    expect(row.employeeDid).toBe(SERVING_DID);
    expect(row.servingDid).toBe(orgDid);
    expect((await getProvision(row.id))?.employeeDid).toBe(SERVING_DID);
    expect((await listProvisions(orgDid))[0].employeeDid).toBe(SERVING_DID);
    expect((await createProvision({ ...input, employeeDid: SERVING_DID })).employeeDid).toBe(SERVING_DID);
    expect(mintAgentIdentityMock).toHaveBeenCalledTimes(1);
    expect(publishMock).toHaveBeenCalledWith('agent.provisioned', expect.objectContaining({
      payload: expect.objectContaining({ servingDid: orgDid, employeeDid: SERVING_DID }),
    }));
  });
  it.each([null, 42, {}])('rejects invalid employee override %j before any write', async employeeDid => {
    employeeFixture();
    await expect(createProvision({ ...input, employeeDid })).rejects.toMatchObject({ status: 400, message: 'Invalid employeeDid' });
    expect(store.size).toBe(0);
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
  });
  it.each([orgDid, 'did:imajin:other-employee'])('rejects a nonmember assignment %s before writing', async employeeDid => {
    employeeFixture();
    await expect(createProvision({ ...input, employeeDid })).rejects.toMatchObject({ status: 403 });
    expect(store.size).toBe(0);
  });
  it.each(['nonmember', 'removed', 'suspended', 'bot', 'wrong org', 'org actor', 'missing actor'])('rejects %s employees before writing', async failure => {
    employeeFixture();
    if (failure === 'nonmember') memberStore.clear();
    if (failure === 'removed') memberStore.get('employee')!.removedAt = new Date();
    if (failure === 'suspended') identityStore.get(SERVING_DID)!.suspendedAt = new Date();
    if (failure === 'bot') identityStore.get(SERVING_DID)!.subtype = 'agent';
    if (failure === 'wrong org') memberStore.get('employee')!.identityDid = 'did:imajin:foreign-org';
    const actorDid = failure === 'org actor' ? orgDid : failure === 'missing actor' ? undefined : SERVING_DID;
    await expect(createProvision({ ...input, actorDid })).rejects.toMatchObject({ status: 403 });
    expect(store.size).toBe(0);
    expect(mintAgentIdentityMock).not.toHaveBeenCalled();
  });
  it('does not rebind an existing provision through another employee or legacy idempotency replay', async () => {
    employeeFixture();
    const row = await createProvision(input);
    store.set(row.id, { ...store.get(row.id), employeeDid: 'did:imajin:other-employee' });
    await expect(createProvision(input)).rejects.toMatchObject({ status: 400, message: 'employee_acceptance_required' });
    expect(store.get(row.id)?.employeeDid).toBe('did:imajin:other-employee');
    store.set(row.id, { ...store.get(row.id), employeeDid: null });
    await expect(createProvision(input)).rejects.toMatchObject({ status: 400, message: 'employee_acceptance_required' });
  });
  it('rechecks employee membership before returning an idempotent replay', async () => {
    employeeFixture();
    await createProvision(input);
    memberStore.get('employee')!.removedAt = new Date();
    await expect(createProvision(input)).rejects.toMatchObject({ status: 403 });
    expect(store.size).toBe(1);
  });
  it('leaves personal provisions nullable without inventing org membership', async () => {
    const row = await createProvision({ ...input, servingDid: SERVING_DID });
    expect(row.employeeDid).toBeNull();
    expect(memberStore.size).toBe(0);
  });
});
