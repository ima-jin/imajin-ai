import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const { insertCalls, conflictSets, insertMock } = vi.hoisted(() => {
  const insertCalls: Array<{ table: string; values: Record<string, unknown> }> = [];
  const conflictSets: Record<string, unknown>[] = [];
  const insertMock = vi.fn((table: { __name: string }) => ({
    values: (v: Record<string, unknown>) => {
      insertCalls.push({ table: table.__name, values: v });
      const result = Promise.resolve(undefined) as Promise<undefined> & {
        onConflictDoUpdate: (opts: { set: Record<string, unknown> }) => Promise<undefined>;
      };
      result.onConflictDoUpdate = ({ set }) => {
        conflictSets.push(set);
        return Promise.resolve(undefined);
      };
      return result;
    },
  }));
  return { insertCalls, conflictSets, insertMock };
});

vi.mock('@/src/db', () => ({
  db: { insert: insertMock },
  usageIncurred: { __name: 'usageIncurred' },
  transactions: { __name: 'transactions' },
  balanceRollups: {
    __name: 'balanceRollups',
    did: 'did',
    date: 'date',
    service: 'service',
    earned: 'earned',
    spent: 'spent',
    txCount: 'tx_count',
  },
}));

vi.mock('drizzle-orm', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ sql: strings.join('?'), values }),
}));

vi.mock('@/src/lib/kernel/id', () => ({
  generateId: vi.fn((prefix: string) => `${prefix}_test`),
}));

vi.mock('@/src/lib/kernel/connector-registry', () => ({
  getConnector: (id: string) => (id === 'xai' ? { connectorDid: 'did:imajin:xai-connector' } : undefined),
}));

vi.mock('@/src/lib/kernel/connector-registry-store', () => ({
  connectorRegistryId: (ownerDid: string, provider: string) => `conn_${ownerDid}_${provider}`,
}));

const { logError } = vi.hoisted(() => ({ logError: vi.fn() }));
vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: logError }),
}));

const { mockPublish } = vi.hoisted(() => ({ mockPublish: vi.fn(() => Promise.resolve()) }));
vi.mock('@imajin/bus', () => ({ publish: mockPublish }));

vi.mock('@/src/lib/kernel/node-identity', () => ({
  getNodeDid: vi.fn(async () => 'did:imajin:testnode'),
}));

import { recordInferenceUsage, publishUsageIncurred, type RecordInferenceUsageParams } from '../usage-ledger';
import { recordTypesafeUsage } from '../../typesafe/usage';
import { recordPresenceQueryUsage } from '../presence-query-usage';
import { generateId } from '@/src/lib/kernel/id';
import { getNodeDid } from '@/src/lib/kernel/node-identity';
import { forwardOpenAiCompatible } from '../completions/openai-compatible-adapter';
import { getChainConfig } from '../../../../../../packages/bus/src/config';
import { usageProjectionReactor } from '../../../../../../packages/bus/src/reactors/usage-projection';
import type { BusEvent } from '../../../../../../packages/bus/src/types';

const { projectionSql } = vi.hoisted(() => ({ projectionSql: vi.fn() }));
vi.mock('@imajin/db', () => ({ getClient: () => projectionSql }));

const OWNER = 'did:imajin:supplier';

beforeEach(() => {
  insertCalls.length = 0;
  conflictSets.length = 0;
  insertMock.mockClear();
  logError.mockClear();
  mockPublish.mockClear();
  mockPublish.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Flush the microtask queue so the fire-and-forget publish().catch() chain settles. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function publishedPayload(): Record<string, unknown> {
  expect(mockPublish).toHaveBeenCalledTimes(1);
  expect(insertCalls.some(call => call.table === 'usageIncurred')).toBe(false);
  return mockPublish.mock.calls[0][1].payload;
}

describe('recordInferenceUsage', () => {
  it('has no direct usage table import or insert in the emitter', () => {
    const source = readFileSync(new URL('../usage-ledger.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('usageIncurred');
    expect(source).not.toContain('INSERT INTO usage.incurred');
  });

  it('counts a synchronous bus failure once and does not insert a usage row', async () => {
    mockPublish.mockImplementationOnce(() => { throw new Error('synchronous publish failure'); });
    await expect(recordInferenceUsage({ principalDid: OWNER, provider: 'local', model: 'llama3' })).resolves.toBeUndefined();
    await flushMicrotasks();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'usage_publish_failed', source: 'inference-passthrough',
      err: 'Error: synchronous publish failure',
    }), expect.any(String));
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(insertCalls).toHaveLength(0);
  });

  it('counts receipt preparation failure once without publishing or falling back to SQL', async () => {
    vi.mocked(generateId).mockImplementationOnce(() => { throw new Error('id unavailable'); });
    await expect(recordInferenceUsage({ principalDid: OWNER, provider: 'local', model: 'llama3' })).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'usage_publish_failed', source: 'inference-passthrough', err: 'Error: id unavailable',
    }), expect.any(String));
    expect(mockPublish).not.toHaveBeenCalled();
    expect(insertCalls).toHaveLength(0);
  });

  it('counts node identity failure once without an unsigned fallback', async () => {
    vi.mocked(getNodeDid).mockRejectedValueOnce(new Error('identity unavailable'));
    await recordInferenceUsage({ principalDid: OWNER, provider: 'local', model: 'llama3' });
    await flushMicrotasks();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'usage_publish_failed', source: 'inference-passthrough', err: 'Error: identity unavailable',
    }), expect.any(String));
    expect(mockPublish).not.toHaveBeenCalled();
    expect(insertCalls).toHaveLength(0);
  });

  it('does not wait for a slow publisher', async () => {
    let finish!: () => void;
    mockPublish.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await recordInferenceUsage({ principalDid: OWNER, provider: 'local', model: 'llama3' });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
    expect(insertCalls).toHaveLength(0);
    finish();
    await flushMicrotasks();
  });

  it('serves the completion unchanged when receipt publishing rejects', async () => {
    mockPublish.mockRejectedValueOnce(new Error('bus unavailable'));
    const upstream = { id: 'completion_fail_open', choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(upstream)));
    const response = await forwardOpenAiCompatible({
      connector: 'xai', credentialDid: OWNER, provider: 'openai', modelId: 'grok-4',
      apiKey: '', baseURL: 'https://provider.test/v1',
    }, { messages: [] }, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(upstream);
    await flushMicrotasks();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'usage_publish_failed', source: 'inference-passthrough',
    }), expect.any(String));
    expect(insertCalls.map(call => call.table)).toEqual(['transactions', 'balanceRollups']);
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });

  it('emits exactly one instance-attributed org fact through the shared session-aware emitter', async () => {
    await recordInferenceUsage({
      principalDid: OWNER, agentDid: 'did:imajin:instance', instanceId: 'inst_hosted',
      sessionId: 'hosted-session', turnId: 'hosted-turn', provider: 'anthropic', model: 'chosen',
      metadata: { orgDid: OWNER, format: 'anthropic-messages' },
    });
    await flushMicrotasks();
    expect(insertCalls.filter(call => call.table === 'usageIncurred')).toHaveLength(0);
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockPublish).toHaveBeenCalledWith('usage.incurred', expect.objectContaining({
      subject: OWNER, payload: expect.objectContaining({
        actingFor: OWNER, agentDid: 'did:imajin:instance', sessionId: 'hosted-session', turnId: 'hosted-turn',
        metadata: { orgDid: OWNER, instanceId: 'inst_hosted', format: 'anthropic-messages' },
      }),
    }));
  });
  it.each(['speaker_personal', 'agent_own', 'speaker_org_grant', 'org'] as const)(
    'publishes %s speaker evidence while billing only the credential owner', async keySource => {
      await recordInferenceUsage({
        principalDid: OWNER, agentDid: 'did:imajin:bot', provider: 'xai', model: 'grok-4',
        speakerDid: 'did:imajin:speaker', speakerReferenceId: 'msg_prompt', keySource,
        tokensIn: 1_000_000, tokensOut: 1_000_000,
      });
      expect(publishedPayload()).toMatchObject({
        actingFor: OWNER, agentDid: 'did:imajin:bot',
        speakerDid: 'did:imajin:speaker', speakerReferenceId: 'msg_prompt', keySource,
      });
      expect(insertCalls.map(call => call.table)).toEqual(['transactions', 'balanceRollups']);
      expect(insertCalls[0].values.fromDid).toBe(OWNER);
      expect(insertCalls[1].values.did).toBe(OWNER);
    },
  );

  it('publishes complete computed-cost projection data after the synchronous debit', async () => {
    await recordInferenceUsage({
      principalDid: OWNER, agentDid: 'did:imajin:openclaw-app', provider: 'xai', model: 'grok-4',
      sessionId: 'sess_1', turnId: 'turn_1', externalId: 'upstream', warpRunId: 'run',
      tokensIn: 1_000_000, tokensOut: 1_000_000,
    });
    expect(publishedPayload()).toMatchObject({
      attestationClass: 'system', issuerDid: 'did:imajin:testnode', actingFor: OWNER,
      usageId: 'usage_test', context_id: 'usage_test', context_type: 'usage',
      sessionId: 'sess_1', turnId: 'turn_1', externalId: 'upstream', warpRunId: 'run',
      agentDid: 'did:imajin:openclaw-app', source: 'inference-passthrough',
      resource: 'model:xai/grok-4', provider: 'xai', model: 'grok-4',
      connectorId: `conn_${OWNER}_xai`, tokensIn: 1_000_000, tokensOut: 1_000_000,
      costEstimateUsd: 18, quantity: 2_000_000, unit: 'tokens', transactionId: 'tx_test',
    });
    expect(insertCalls[0].values).toMatchObject({
      id: 'tx_test', service: 'inference', type: 'query', fromDid: OWNER,
      toDid: 'did:imajin:xai-connector', amount: '18.00000000', currency: 'USD',
      status: 'completed', source: 'credit',
      metadata: { provider: 'xai', model: 'grok-4', connectorId: `conn_${OWNER}_xai`, sessionId: 'sess_1', turnId: 'turn_1' },
    });
    expect(insertCalls[0].values.metadata).not.toHaveProperty('tokensIn');
    expect(insertCalls[0].values.metadata).not.toHaveProperty('tokensOut');
    expect(insertCalls[1].values).toMatchObject({
      did: OWNER, service: 'inference', spent: '18.00000000', earned: '0', txCount: 1,
    });
    expect(conflictSets).toEqual([{
      spent: { sql: '? + ?', values: ['spent', '18.00000000'] },
      txCount: { sql: '? + 1', values: ['tx_count'] },
    }]);
  });

  it('meters embeddings and preserves upstream explicit cost instead of local pricing', async () => {
    await recordInferenceUsage({
      principalDid: OWNER, agentDid: 'did:imajin:box', provider: 'openrouter',
      model: 'provider/embedding-model', tokensIn: 100, tokensOut: 0, explicitCostUsd: 0.001,
      metadata: { format: 'embeddings' },
    });
    expect(publishedPayload()).toMatchObject({
      actingFor: OWNER, agentDid: 'did:imajin:box', metadata: { format: 'embeddings' },
      resource: 'model:openrouter/provider/embedding-model', connectorId: `conn_${OWNER}_openrouter`,
      tokensIn: 100, tokensOut: 0, quantity: 100, costEstimateUsd: 0.001, transactionId: 'tx_test',
    });
    expect(insertCalls[0].values.amount).toBe('0.00100000');
  });

  it('meters Moonshot from the rate card without inventing billed costs', async () => {
    await recordInferenceUsage({
      principalDid: OWNER, provider: 'moonshot', model: 'kimi-k2-0711-preview',
      tokensIn: 1_000_000, tokensOut: 1_000_000, externalId: 'moonshot-completion',
    });
    expect(publishedPayload()).toMatchObject({
      provider: 'moonshot', resource: 'model:moonshot/kimi-k2-0711-preview',
      costEstimateUsd: 3.1, externalId: 'moonshot-completion',
    });
  });

  it.each(['xai', 'moonshot'] as const)('publishes unknown %s usage without inventing cost or debiting', async provider => {
    await recordInferenceUsage({ principalDid: OWNER, provider, model: 'unknown' });
    expect(publishedPayload()).toMatchObject({
      provider, costEstimateUsd: null, quantity: null, unit: null, transactionId: null,
    });
    expect(publishedPayload()).not.toHaveProperty('tokensIn');
    expect(publishedPayload()).not.toHaveProperty('tokensOut');
    expect(insertCalls).toHaveLength(0);
  });

  it('publishes zero local cost without writing a transaction', async () => {
    await recordInferenceUsage({ principalDid: OWNER, provider: 'local', model: 'llama3', tokensIn: 500, tokensOut: 500 });
    expect(publishedPayload()).toMatchObject({
      resource: 'model:local/llama3', tokensIn: 500, tokensOut: 500,
      costEstimateUsd: 0, quantity: 1000, transactionId: null,
    });
    expect(insertCalls).toHaveLength(0);
  });

  it('publishes upstream errors as unpriced even with tokens and an explicit cost', async () => {
    await recordInferenceUsage({
      principalDid: OWNER, provider: 'xai', model: 'grok-4', tokensIn: 1_000_000,
      tokensOut: 1_000_000, explicitCostUsd: 10, status: 'error',
    });
    expect(publishedPayload()).toMatchObject({ status: 'error', costEstimateUsd: null, transactionId: null });
    expect(insertCalls).toHaveLength(0);
  });

  it('omits an error marker for normal calls', async () => {
    await recordInferenceUsage({ principalDid: OWNER, provider: 'local', model: 'llama3' });
    expect(publishedPayload()).not.toHaveProperty('status');
  });

  it('uses a synthesized connector DID for providers outside the static registry', async () => {
    await recordInferenceUsage({ principalDid: OWNER, provider: 'openai', model: 'gpt-4o', tokensIn: 1, tokensOut: 1 });
    expect(insertCalls[0].values.toDid).toBe('did:imajin:openai-connector');
  });

  it('fails open on bus rejection without an unsigned usage fallback or another debit', async () => {
    mockPublish.mockRejectedValueOnce(new Error('bus unavailable'));
    await expect(recordInferenceUsage({
      principalDid: OWNER, provider: 'xai', model: 'grok-4', tokensIn: 1, tokensOut: 1,
    })).resolves.toBeUndefined();
    await flushMicrotasks();
    expect(insertCalls.map(call => call.table)).toEqual(['transactions', 'balanceRollups']);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'usage_publish_failed', source: 'inference-passthrough', usageId: 'usage_test',
      principalDid: OWNER, resource: 'model:xai/grok-4', err: 'Error: bus unavailable',
    }), expect.any(String));
  });

  it('does not wait for bus latency after completing the debit', async () => {
    mockPublish.mockReturnValueOnce(new Promise(() => {}));
    await recordInferenceUsage({ principalDid: OWNER, provider: 'xai', model: 'grok-4', tokensIn: 1, tokensOut: 1 });
    expect(insertCalls.map(call => call.table)).toEqual(['transactions', 'balanceRollups']);
  });

  it('preserves fail-open behavior on synchronous debit failure without publishing a false transaction link', async () => {
    insertMock.mockImplementationOnce(() => { throw new Error('debit unavailable'); });
    await expect(recordInferenceUsage({
      principalDid: OWNER, provider: 'xai', model: 'grok-4', tokensIn: 1, tokensOut: 1,
    })).resolves.toBeUndefined();
    expect(mockPublish).not.toHaveBeenCalled();
  });
});

describe('receipt projection SQL integration', () => {
  it.each([OWNER, 'did:imajin:business'])('Ask Me %s publishes a system receipt, then only the reactor creates its row', async (actingForDid) => {
    const pg = new PGlite();
    try {
      const baseline = readFileSync(new URL('../../../../../../migrations/0001_kernel_baseline.sql', import.meta.url), 'utf8');
      const table = baseline.match(/CREATE TABLE usage\.incurred \([\s\S]*?\n\);/)?.[0];
      await pg.exec(`CREATE SCHEMA usage; ${table} ALTER TABLE usage.incurred ADD PRIMARY KEY (id);`);
      const migration = readFileSync(new URL('../../../../../../migrations/0247_inference_turn_speaker.sql', import.meta.url), 'utf8');
      await pg.exec(migration);
      await pg.exec(migration); // Forward migration is safe to repeat.
      projectionSql.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.reduce((result, part, index) => result + (index ? `$${index}` : '') + part, '');
        return (await pg.query(text, values)).rows;
      });

      await recordPresenceQueryUsage({
        queryId: 'query_ask_me', actingForDid, requesterDid: 'did:imajin:requester',
        mode: 'query', provider: 'anthropic', modelId: 'claude-sonnet-4-20250514',
        promptTokens: 10, completionTokens: 5, costUsd: 0.001, settled: true,
      });
      await flushMicrotasks();
      expect(insertCalls).toHaveLength(0);
      expect(mockPublish).toHaveBeenCalledTimes(1);
      const [type, published] = mockPublish.mock.calls[0];
      expect(type).toBe('usage.incurred');
      expect(published).toMatchObject({
        issuer: 'did:imajin:testnode', subject: actingForDid, scope: 'usage',
        payload: {
          attestationClass: 'system', issuerDid: 'did:imajin:testnode', actingFor: actingForDid,
          context_id: 'usage_test', context_type: 'usage', source: 'presence:query',
          metadata: { queryId: 'query_ask_me', requesterDid: 'did:imajin:requester', mode: 'query', settled: true, settleAmount: 0.001 },
        },
      });
      expect((await pg.query('SELECT * FROM usage.incurred')).rows).toHaveLength(0);

      const event = { ...published, type } as BusEvent;
      await usageProjectionReactor(event, {});
      const projected = await pg.query('SELECT * FROM usage.incurred');
      expect(projected.rows).toHaveLength(1);
      expect(projected.rows[0]).toMatchObject({
        id: 'usage_test', principal_did: actingForDid, agent_did: 'did:imajin:requester',
        source: 'presence:query', resource: 'model:anthropic/claude-sonnet-4-20250514',
        provider: 'anthropic', model: 'claude-sonnet-4-20250514',
        tokens_in: 10, tokens_out: 5, cost_usd: '0.00100000', quantity: '15.000000', unit: 'tokens',
        external_id: 'query_ask_me', created_at: new Date(published.payload.ts),
      });
      await usageProjectionReactor({ ...event, id: 'replayed-delivery' }, {});
      expect(await pg.query('SELECT * FROM usage.incurred')).toEqual(projected);
    } finally {
      await pg.close();
    }
  }, 30_000);
  it.each([OWNER, 'did:imajin:business'])('TypeSafe %s publishes the system receipt as its only write, then projects and replays it', async (ownerDid) => {
    const pg = new PGlite();
    try {
      const baseline = readFileSync(new URL('../../../../../../migrations/0001_kernel_baseline.sql', import.meta.url), 'utf8');
      const table = baseline.match(/CREATE TABLE usage\.incurred \([\s\S]*?\n\);/)?.[0];
      await pg.exec(`CREATE SCHEMA usage; ${table} ALTER TABLE usage.incurred ADD PRIMARY KEY (id);`);
      const migration = readFileSync(new URL('../../../../../../migrations/0247_inference_turn_speaker.sql', import.meta.url), 'utf8');
      await pg.exec(migration);
      await pg.exec(migration); // Forward migration is safe to repeat.
      projectionSql.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.reduce((result, part, index) => result + (index ? `$${index}` : '') + part, '');
        return (await pg.query(text, values)).rows;
      });
      await recordTypesafeUsage({
        ownerDid, agentDid: 'did:imajin:delegated', model: 'jev', tokensIn: 100, tokensOut: 0,
        sessionId: 'session', turnId: 'turn', externalId: 'upstream', warpRunId: 'run',
      });
      await flushMicrotasks();
      expect(insertCalls).toHaveLength(0);
      const [type, published] = mockPublish.mock.calls[0];
      expect(type).toBe('usage.incurred');
      expect(published.payload).toMatchObject({
        attestationClass: 'system', issuerDid: 'did:imajin:testnode', actingFor: ownerDid,
        agentDid: 'did:imajin:delegated', provider: 'typesafe', model: 'jev',
        connectorId: `conn_${ownerDid}_typesafe`, tokensIn: 100, tokensOut: 0,
        transactionId: null, metadata: { meteringOnly: true }, warpRunId: 'run',
      });
      expect((await pg.query('SELECT * FROM usage.incurred')).rows).toHaveLength(0);
      const event = { ...published, type } as BusEvent;
      await usageProjectionReactor(event, {});
      const first = await pg.query('SELECT * FROM usage.incurred');
      expect(first.rows).toHaveLength(1);
      expect(first.rows[0]).toMatchObject({
        id: 'usage_test', principal_did: ownerDid, agent_did: 'did:imajin:delegated',
        session_id: 'session', turn_id: 'turn', external_id: 'upstream',
        cost_usd: '0.00000420', transaction_id: null, created_at: new Date(published.payload.ts),
      });
      await usageProjectionReactor({ ...event, id: 'different-delivery-id' }, {});
      expect(await pg.query('SELECT * FROM usage.incurred')).toEqual(first);
    } finally {
      await pg.close();
    }
  }, 30_000);

  it.each([
    { principalDid: OWNER, stream: false },
    { principalDid: OWNER, stream: true },
    { principalDid: 'did:imajin:business', stream: false },
    { principalDid: 'did:imajin:business', stream: true },
  ])('passthrough $principalDid stream=$stream publishes one system receipt and only projection writes its row', async ({ principalDid, stream }) => {
    const pg = new PGlite();
    try {
      const baseline = readFileSync(new URL('../../../../../../migrations/0001_kernel_baseline.sql', import.meta.url), 'utf8');
      const table = baseline.match(/CREATE TABLE usage\.incurred \([\s\S]*?\n\);/)?.[0];
      await pg.exec(`CREATE SCHEMA usage; ${table} ALTER TABLE usage.incurred ADD PRIMARY KEY (id);`);
      const migration = readFileSync(new URL('../../../../../../migrations/0247_inference_turn_speaker.sql', import.meta.url), 'utf8');
      await pg.exec(migration);
      await pg.exec(migration); // Forward migration is safe to repeat.
      const upstream = { id: 'completion_test', choices: [], usage: { prompt_tokens: 100, completion_tokens: 50 } };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
        stream ? `data: ${JSON.stringify(upstream)}\n\ndata: [DONE]\n\n` : JSON.stringify(upstream),
        { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } },
      )));
      const response = await forwardOpenAiCompatible({
        connector: 'xai', credentialDid: principalDid, provider: 'openai', modelId: 'grok-4',
        apiKey: '', baseURL: 'https://provider.test/v1',
        speakerDid: 'did:imajin:speaker', speakerReferenceId: 'msg_prompt',
        keySource: principalDid === OWNER ? 'speaker_personal' : 'org',
      }, { messages: [], stream }, {
        sessionId: 'session_test', turnId: 'turn_test', warpRunId: 'run_test', agentDid: 'did:imajin:delegated',
      });
      expect(response.status).toBe(200);
      await response.text();
      await vi.waitFor(() => expect(mockPublish).toHaveBeenCalledTimes(1));
      await flushMicrotasks();
      expect((await pg.query('SELECT * FROM usage.incurred')).rows).toHaveLength(0);
      expect(insertCalls.map(call => call.table)).toEqual(['transactions', 'balanceRollups']);
      projectionSql.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.reduce((result, part, index) => result + (index ? `$${index}` : '') + part, '');
        return (await pg.query(text, values)).rows;
      });
      const [type, published] = mockPublish.mock.calls[0];
      expect(type).toBe('usage.incurred');
      expect(published).toMatchObject({
        issuer: 'did:imajin:testnode', subject: principalDid, scope: 'usage',
        payload: {
          attestationClass: 'system', issuerDid: 'did:imajin:testnode', actingFor: principalDid,
          source: 'inference-passthrough', usageId: 'usage_test', context_id: 'usage_test',
          warpRunId: 'run_test',
        },
      });
      const chain = await getChainConfig(type, published.scope);
      expect(chain.reactors.filter(reactor => reactor.enabled).map(reactor => reactor.type))
        .toEqual(['attestation', 'emit', 'usage-projection']);
      const event = { ...published, type } as BusEvent;
      await usageProjectionReactor(event, {});
      const projected = await pg.query('SELECT * FROM usage.incurred');
      expect(projected.rows).toHaveLength(1);
      expect(projected.rows[0]).toMatchObject({
        id: 'usage_test', principal_did: principalDid, agent_did: 'did:imajin:delegated',
        source: 'inference-passthrough', resource: 'model:xai/grok-4', provider: 'xai', model: 'grok-4',
        connector_id: `conn_${principalDid}_xai`, tokens_in: 100, tokens_out: 50,
        cost_usd: '0.00105000', quantity: '150.000000', unit: 'tokens', transaction_id: 'tx_test',
        session_id: 'session_test', turn_id: 'turn_test', external_id: 'completion_test', status: null,
        speaker_did: 'did:imajin:speaker', speaker_reference_id: 'msg_prompt',
        key_source: principalDid === OWNER ? 'speaker_personal' : 'org',
        created_at: new Date(published.payload.ts),
      });
      await usageProjectionReactor({ ...event, id: 'replayed-delivery' }, {});
      expect(await pg.query('SELECT * FROM usage.incurred')).toEqual(projected);
      expect(mockPublish).toHaveBeenCalledTimes(1);
    } finally {
      await pg.close();
    }
  }, 30_000);

  const passthroughCases: Array<{
    name: string;
    params: Pick<RecordInferenceUsageParams, 'provider' | 'model' | 'tokensIn' | 'tokensOut' | 'explicitCostUsd' | 'status' | 'metadata'>;
    expected: Record<string, unknown>;
    charged: boolean;
  }> = [
    { name: 'completions', params: { provider: 'xai', model: 'grok-4', tokensIn: 100, tokensOut: 50 },
      expected: { cost_usd: '0.00105000', tokens_in: 100, tokens_out: 50, quantity: '150.000000', unit: 'tokens', status: null }, charged: true },
    { name: 'anthropic-messages', params: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', tokensIn: 10, tokensOut: 5,
      explicitCostUsd: 0.03, metadata: { format: 'anthropic-messages', cacheReadInputTokens: 7 } },
      expected: { cost_usd: '0.03000000', tokens_in: 10, tokens_out: 5, quantity: '15.000000', unit: 'tokens', status: null }, charged: true },
    { name: 'unknown usage', params: { provider: 'xai', model: 'grok-4' },
      expected: { cost_usd: null, tokens_in: null, tokens_out: null, quantity: null, unit: null, status: null }, charged: false },
    { name: 'local zero cost', params: { provider: 'local', model: 'llama3', tokensIn: 0, tokensOut: 0 },
      expected: { cost_usd: '0.00000000', tokens_in: 0, tokens_out: 0, quantity: '0.000000', unit: 'tokens', status: null }, charged: false },
    { name: 'upstream error', params: { provider: 'xai', model: 'grok-4', tokensIn: 100, tokensOut: 50, status: 'error' },
      expected: { cost_usd: null, tokens_in: 100, tokens_out: 50, quantity: '150.000000', unit: 'tokens', status: 'error' }, charged: false },
  ];

  describe.each([OWNER, 'did:imajin:business'])('passthrough principal %s', principalDid => {
    it.each(passthroughCases)('$name projects only from its system receipt, replays idempotently and rebuilds identically', async ({ params, expected, charged }) => {
      const pg = await createProjectionDatabase();
      const rebuilt = await createProjectionDatabase();
      try {
        await recordInferenceUsage({
          principalDid, agentDid: 'did:imajin:delegated', sessionId: 'session', turnId: 'turn',
          externalId: 'upstream', warpRunId: 'run', speakerDid: 'did:imajin:speaker',
          speakerReferenceId: 'msg_prompt', keySource: principalDid === OWNER ? 'speaker_personal' : 'org',
          ...params,
        });
        await flushMicrotasks();
        const expectedWrites = charged ? ['transactions', 'balanceRollups'] : [];
        expect(insertCalls.map(call => call.table)).toEqual(expectedWrites);
        const debitBefore = structuredClone(insertCalls);
        const rollupBefore = structuredClone(conflictSets);
        const [type, published] = mockPublish.mock.calls[0];
        expect(type).toBe('usage.incurred');
        expect(published).toMatchObject({
          issuer: 'did:imajin:testnode', subject: principalDid, scope: 'usage',
          payload: { attestationClass: 'system', actingFor: principalDid, warpRunId: 'run' },
        });
        if (params.metadata) expect(published.payload.metadata).toEqual(params.metadata);
        expect((await pg.query('SELECT * FROM usage.incurred')).rows).toHaveLength(0);

        const event = { ...published, type } as BusEvent;
        bindProjectionDatabase(pg);
        await usageProjectionReactor(event, {});
        const projected = await pg.query('SELECT * FROM usage.incurred');
        expect(projected.rows).toHaveLength(1);
        expect(projected.rows[0]).toEqual({
          id: 'usage_test', principal_did: principalDid, agent_did: 'did:imajin:delegated',
          session_id: 'session', turn_id: 'turn', external_id: 'upstream',
          source: 'inference-passthrough', resource: `model:${params.provider}/${params.model}`,
          provider: params.provider, model: params.model, connector_id: `conn_${principalDid}_${params.provider}`,
          transaction_id: charged ? 'tx_test' : null, pricing: null,
          speaker_did: 'did:imajin:speaker', speaker_reference_id: 'msg_prompt',
          key_source: principalDid === OWNER ? 'speaker_personal' : 'org',
          created_at: new Date(published.payload.ts), ...expected,
        });
        await usageProjectionReactor(event, {});
        await usageProjectionReactor({ ...event, id: 'redelivery', timestamp: '2099-01-01T00:00:00Z' }, {});
        expect(await pg.query('SELECT * FROM usage.incurred')).toEqual(projected);

        // Rebuild into a fresh store; never delete retained ledger history.
        bindProjectionDatabase(rebuilt);
        await usageProjectionReactor(event, {});
        expect(await rebuilt.query('SELECT * FROM usage.incurred')).toEqual(projected);
        expect(insertCalls).toEqual(debitBefore);
        expect(conflictSets).toEqual(rollupBefore);
      } finally {
        await pg.close();
        await rebuilt.close();
      }
    }, 30_000);
  });
});

describe('publishUsageIncurred — optional metadata passthrough (#1956)', () => {
  it('carries optional pricing provenance without inventing it for legacy publishers', async () => {
    await publishUsageIncurred({
      usageId: 'usage_priced', principalDid: OWNER, resource: 'model:local/test',
      source: 'test', quantity: 0, costUsd: 0, provider: 'local', model: 'test',
      connectorId: 'conn_test', tokensIn: 0, tokensOut: 0, pricing: { basis: 'meter' }, status: 'error',
    });
    expect(mockPublish).toHaveBeenCalledWith('usage.incurred', expect.objectContaining({
      payload: expect.objectContaining({
        provider: 'local', model: 'test', connectorId: 'conn_test', tokensIn: 0, tokensOut: 0,
        pricing: { basis: 'meter' }, status: 'error',
      }),
    }));
  });
  it('carries emitter-specific metadata in the published payload when given', async () => {
    await publishUsageIncurred({
      usageId: 'usage_1',
      principalDid: OWNER,
      resource: 'model:anthropic/claude-sonnet-4-20250514',
      quantity: 15,
      unit: 'tokens',
      costUsd: 0.05,
      source: 'presence:query',
      metadata: { queryId: 'q1', requesterDid: 'did:imajin:requester', settled: true, settleAmount: 0.05, mode: 'query' },
    });

    expect(mockPublish).toHaveBeenCalledWith(
      'usage.incurred',
      expect.objectContaining({
        payload: expect.objectContaining({
          source: 'presence:query',
          metadata: { queryId: 'q1', requesterDid: 'did:imajin:requester', settled: true, settleAmount: 0.05, mode: 'query' },
        }),
      }),
    );
  });

  it('omits metadata entirely from the payload when not given — existing emitters unaffected', async () => {
    await publishUsageIncurred({
      usageId: 'usage_2',
      principalDid: OWNER,
      resource: 'model:xai/grok-4',
      quantity: 10,
      costUsd: 1,
      source: 'inference-passthrough',
    });

    const call = mockPublish.mock.calls.find(([, event]) => (event as { payload: { usageId: string } }).payload.usageId === 'usage_2');
    expect(call?.[1].payload).not.toHaveProperty('metadata');
    for (const field of ['provider', 'model', 'connectorId', 'tokensIn', 'tokensOut', 'pricing', 'status']) {
      expect(call?.[1].payload).not.toHaveProperty(field);
    }
  });
});


async function createProjectionDatabase(): Promise<PGlite> {
  const pg = new PGlite();
  const baseline = readFileSync(new URL('../../../../../../migrations/0001_kernel_baseline.sql', import.meta.url), 'utf8');
  const table = baseline.match(/CREATE TABLE usage\.incurred \([\s\S]*?\n\);/)?.[0];
  await pg.exec(`CREATE SCHEMA usage; ${table} ALTER TABLE usage.incurred ADD PRIMARY KEY (id);`);
  await pg.exec(readFileSync(new URL('../../../../../../migrations/0247_inference_turn_speaker.sql', import.meta.url), 'utf8'));
  return pg;
}

function bindProjectionDatabase(pg: PGlite): void {
  projectionSql.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((result, part, index) => result + (index ? `$${index}` : '') + part, '');
    return (await pg.query(text, values)).rows;
  });
}
