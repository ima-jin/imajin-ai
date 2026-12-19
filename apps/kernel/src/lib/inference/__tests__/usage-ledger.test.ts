import { describe, it, expect, vi, beforeEach } from 'vitest';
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
  generateId: (prefix: string) => `${prefix}_test`,
}));

vi.mock('@/src/lib/kernel/connector-registry', () => ({
  getConnector: (id: string) => (id === 'xai' ? { connectorDid: 'did:imajin:xai-connector' } : undefined),
}));

vi.mock('@/src/lib/kernel/connector-registry-store', () => ({
  connectorRegistryId: (ownerDid: string, provider: string) => `conn_${ownerDid}_${provider}`,
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const { mockPublish } = vi.hoisted(() => ({ mockPublish: vi.fn(() => Promise.resolve()) }));
vi.mock('@imajin/bus', () => ({ publish: mockPublish }));

vi.mock('@/src/lib/kernel/node-identity', () => ({
  getNodeDid: vi.fn(async () => 'did:imajin:testnode'),
}));

import { recordInferenceUsage, publishUsageIncurred } from '../usage-ledger';
import { recordTypesafeUsage } from '../../typesafe/usage';
import { recordPresenceQueryUsage } from '../presence-query-usage';
import { usageProjectionReactor } from '../../../../../../packages/bus/src/reactors/usage-projection';
import type { BusEvent } from '../../../../../../packages/bus/src/types';

const { projectionSql } = vi.hoisted(() => ({ projectionSql: vi.fn() }));
vi.mock('@imajin/db', () => ({ getClient: () => projectionSql }));

const OWNER = 'did:imajin:supplier';

beforeEach(() => {
  insertCalls.length = 0;
  conflictSets.length = 0;
  insertMock.mockClear();
  mockPublish.mockClear();
  mockPublish.mockResolvedValue(undefined);
});

/** Flush the microtask queue so the fire-and-forget publish().catch() chain settles. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('recordInferenceUsage', () => {
  it('emits exactly one instance-attributed org fact through the shared session-aware emitter', async () => {
    await recordInferenceUsage({
      principalDid: OWNER, agentDid: 'did:imajin:instance', instanceId: 'inst_hosted',
      sessionId: 'hosted-session', turnId: 'hosted-turn', provider: 'anthropic', model: 'chosen',
      metadata: { orgDid: OWNER, format: 'anthropic-messages' },
    });
    await flushMicrotasks();
    expect(insertCalls.filter(call => call.table === 'usageIncurred')).toHaveLength(1);
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockPublish).toHaveBeenCalledWith('usage.incurred', expect.objectContaining({
      subject: OWNER, payload: expect.objectContaining({
        actingFor: OWNER, agentDid: 'did:imajin:instance', sessionId: 'hosted-session', turnId: 'hosted-turn',
        metadata: { orgDid: OWNER, instanceId: 'inst_hosted', format: 'anthropic-messages' },
      }),
    }));
  });
  it.each(['speaker_personal', 'agent_own', 'speaker_org_grant', 'org'] as const)(
    'persists %s speaker evidence while billing only the credential owner', async keySource => {
      await recordInferenceUsage({
        principalDid: OWNER, agentDid: 'did:imajin:bot', provider: 'xai', model: 'grok-4',
        speakerDid: 'did:imajin:speaker', speakerReferenceId: 'msg_prompt', keySource,
        tokensIn: 1_000_000, tokensOut: 1_000_000,
      });
      await flushMicrotasks();
      expect(insertCalls.find(call => call.table === 'usageIncurred')?.values).toMatchObject({
        principalDid: OWNER, speakerDid: 'did:imajin:speaker', speakerReferenceId: 'msg_prompt', keySource,
      });
      expect(insertCalls.find(call => call.table === 'transactions')?.values.fromDid).toBe(OWNER);
      expect(insertCalls.find(call => call.table === 'balanceRollups')?.values.did).toBe(OWNER);
      expect(mockPublish).toHaveBeenCalledWith('usage.incurred', expect.objectContaining({
        subject: OWNER, payload: expect.objectContaining({
          speakerDid: 'did:imajin:speaker', speakerReferenceId: 'msg_prompt', keySource,
        }),
      }));
    },
  );
  it('charges embedding input tokens to the same model ledger, connector budget and signed usage chain as chat', async () => {
    await recordInferenceUsage({
      principalDid: OWNER, agentDid: 'did:imajin:box', provider: 'openrouter',
      model: 'provider/embedding-model', tokensIn: 100, tokensOut: 0, explicitCostUsd: 0.001,
      metadata: { format: 'embeddings' },
    });
    await flushMicrotasks();
    expect(insertCalls.map(call => call.table)).toEqual(['transactions', 'balanceRollups', 'usageIncurred']);
    expect(insertCalls.find(call => call.table === 'usageIncurred')?.values).toMatchObject({
      principalDid: OWNER, agentDid: 'did:imajin:box', source: 'inference-passthrough',
      resource: 'model:openrouter/provider/embedding-model', connectorId: `conn_${OWNER}_openrouter`,
      tokensIn: 100, tokensOut: 0, quantity: '100.000000', costUsd: '0.00100000', transactionId: 'tx_test',
    });
    expect(insertCalls.find(call => call.table === 'transactions')?.values).toMatchObject({
      fromDid: OWNER, service: 'inference', amount: '0.00100000',
    });
    expect(mockPublish).toHaveBeenCalledWith('usage.incurred', expect.objectContaining({
      subject: OWNER, payload: expect.objectContaining({
        actingFor: OWNER, agentDid: 'did:imajin:box', metadata: { format: 'embeddings' },
        resource: 'model:openrouter/provider/embedding-model', costEstimateUsd: 0.001,
      }),
    }));
  });

  it('meters Moonshot tokens with our rate card as incurred, never a billed statement', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'moonshot',
      model: 'kimi-k2-0711-preview',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
      externalId: 'moonshot-completion',
    });
    const usage = insertCalls.find((call) => call.table === 'usageIncurred')?.values;
    expect(usage).toMatchObject({
      principalDid: OWNER, provider: 'moonshot', source: 'inference-passthrough',
      resource: 'model:moonshot/kimi-k2-0711-preview', costUsd: '3.10000000',
      tokensIn: 1_000_000, tokensOut: 1_000_000, externalId: 'moonshot-completion',
    });
    expect(insertCalls.map((call) => call.table)).toEqual(['transactions', 'balanceRollups', 'usageIncurred']);
  });

  it('keeps missing Moonshot token usage unpriced rather than inventing a zero cost', async () => {
    await recordInferenceUsage({ principalDid: OWNER, provider: 'moonshot', model: 'kimi-k2-0711-preview' });
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].values).toMatchObject({ provider: 'moonshot', costUsd: null, tokensIn: null, tokensOut: null });
  });
  it('writes a usage.incurred row with computed cost, tokens, a linked transaction id, and the #1147 emitter/resource discriminators', async () => {
    await recordInferenceUsage({
      sessionId: 'sess_1',
      turnId: 'turn_1',
      principalDid: OWNER,
      agentDid: 'did:imajin:openclaw-app',
      provider: 'xai',
      model: 'grok-4',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
    });

    const usageInsert = insertCalls.find((c) => c.table === 'usageIncurred');
    expect(usageInsert?.values).toMatchObject({
      id: 'usage_test',
      sessionId: 'sess_1',
      turnId: 'turn_1',
      principalDid: OWNER,
      agentDid: 'did:imajin:openclaw-app',
      source: 'inference-passthrough',
      resource: 'model:xai/grok-4',
      provider: 'xai',
      connectorId: `conn_${OWNER}_xai`,
      model: 'grok-4',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
    });
    expect(usageInsert?.values.costUsd).toBe('18.00000000');
    expect(usageInsert?.values.transactionId).toBe('tx_test');
    // #1148 emitter-agnostic quantity/unit — sum of both token directions.
    expect(usageInsert?.values.quantity).toBe('2000000.000000');
    expect(usageInsert?.values.unit).toBe('tokens');
  });

  it('publishes usage.incurred on the bus after the row is written (#1148)', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'xai',
      model: 'grok-4',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
    });
    await flushMicrotasks();

    expect(mockPublish).toHaveBeenCalledWith(
      'usage.incurred',
      expect.objectContaining({
        issuer: 'did:imajin:testnode',
        subject: OWNER,
        scope: 'usage',
        payload: expect.objectContaining({
          attestationClass: 'system',
          issuerDid: 'did:imajin:testnode',
          actingFor: OWNER,
          resource: 'model:xai/grok-4',
          quantity: 2_000_000,
          unit: 'tokens',
          costEstimateUsd: 18,
          source: 'inference-passthrough',
          usageId: 'usage_test',
          context_id: 'usage_test',
          context_type: 'usage',
        }),
      }),
    );
  });

  it('never throws when the bus publish fails \u2014 the row is already written', async () => {
    mockPublish.mockRejectedValueOnce(new Error('bus unavailable'));

    await expect(
      recordInferenceUsage({ principalDid: OWNER, provider: 'xai', model: 'grok-4', tokensIn: 1, tokensOut: 1 }),
    ).resolves.toBeUndefined();
    await flushMicrotasks();
  });

  it('writes pay.transactions with service=inference and the connector DID as toDid', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'xai',
      model: 'grok-4',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
    });

    const txInsert = insertCalls.find((c) => c.table === 'transactions');
    expect(txInsert?.values).toMatchObject({
      service: 'inference',
      type: 'query',
      fromDid: OWNER,
      toDid: 'did:imajin:xai-connector',
      currency: 'USD',
      status: 'completed',
    });
    // Never crams token counts into pay.transactions.metadata (issue's explicit constraint).
    expect(txInsert?.values.metadata).not.toHaveProperty('tokensIn');
    expect(txInsert?.values.metadata).not.toHaveProperty('tokensOut');
  });

  it('increments the daily pay.balance_rollups spend for service=inference', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'xai',
      model: 'grok-4',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
    });

    expect(conflictSets[0]).toMatchObject({});
    const rollupInsert = insertCalls.find((c) => c.table === 'balanceRollups');
    expect(rollupInsert?.values).toMatchObject({ did: OWNER, service: 'inference', spent: '18.00000000', txCount: 1 });
  });

  it('writes a local (#1957) usage.incurred row with resource=model:local/<id> and costUsd exactly 0, and no transaction row', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'local',
      model: 'llama3',
      tokensIn: 500,
      tokensOut: 500,
    });

    const usageInsert = insertCalls.find((c) => c.table === 'usageIncurred');
    expect(usageInsert?.values).toMatchObject({
      source: 'inference-passthrough',
      resource: 'model:local/llama3',
      provider: 'local',
      model: 'llama3',
      tokensIn: 500,
      tokensOut: 500,
    });
    // costUsd is exactly 0 (a real, computed number) — not null/undefined,
    // and not billed: local inference has no provider invoice behind it.
    expect(usageInsert?.values.costUsd).toBe('0.00000000');
    expect(usageInsert?.values.transactionId).toBeNull();
    expect(insertCalls.find((c) => c.table === 'transactions')).toBeUndefined();
  });

  it('writes only the usage row (null cost, no transaction) when tokens are unknown', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'xai',
      model: 'grok-4',
    });

    expect(insertCalls.map((c) => c.table)).toEqual(['usageIncurred']);
    const usageInsert = insertCalls[0];
    expect(usageInsert.values.costUsd).toBeNull();
    expect(usageInsert.values.tokensIn).toBeNull();
    expect(usageInsert.values.transactionId).toBeNull();
    expect(usageInsert.values.quantity).toBeNull();
    expect(usageInsert.values.unit).toBeNull();
  });

  it('#2202: writes status=error and null cost/no transaction for a failed upstream attempt, even when a cost happened to be computable', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'xai',
      model: 'grok-4',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
      status: 'error',
    });

    const usageInsert = insertCalls.find((c) => c.table === 'usageIncurred');
    expect(usageInsert?.values.status).toBe('error');
    expect(usageInsert?.values.costUsd).toBeNull();
    expect(usageInsert?.values.transactionId).toBeNull();
    expect(insertCalls.find((c) => c.table === 'transactions')).toBeUndefined();
  });

  it('#2202: writes status=null for every normal call, unchanged from before the status field existed', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'xai',
      model: 'grok-4',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
    });

    const usageInsert = insertCalls.find((c) => c.table === 'usageIncurred');
    expect(usageInsert?.values.status).toBeNull();
  });

  it('never throws when the DB write fails \u2014 a metering failure must not fail an already-served completion', async () => {
    insertMock.mockImplementationOnce(() => {
      throw new Error('relation "usage.incurred" does not exist');
    });

    await expect(
      recordInferenceUsage({ principalDid: OWNER, provider: 'xai', model: 'grok-4', tokensIn: 1, tokensOut: 1 }),
    ).resolves.toBeUndefined();
  });

  it('uses explicitCostUsd from the upstream provider instead of computeCostUsd when present (#2188)', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'openrouter',
      model: 'typesafe/jev-1.13',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
      // Deliberately different from what pricing.ts would compute for this
      // model (0.042) — proves the explicit figure wins, not a coincidence.
      explicitCostUsd: 1.23,
    });

    const usageInsert = insertCalls.find((c) => c.table === 'usageIncurred');
    expect(usageInsert?.values.costUsd).toBe('1.23000000');

    const txInsert = insertCalls.find((c) => c.table === 'transactions');
    expect(txInsert?.values.amount).toBe('1.23000000');
  });

  it('falls back to computeCostUsd when explicitCostUsd is not given, unchanged from before #2188', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'xai',
      model: 'grok-4',
      tokensIn: 1_000_000,
      tokensOut: 1_000_000,
    });

    const usageInsert = insertCalls.find((c) => c.table === 'usageIncurred');
    expect(usageInsert?.values.costUsd).toBe('18.00000000');
  });

  it('falls back to a synthesized connector DID when the static registry does not know the provider', async () => {
    await recordInferenceUsage({
      principalDid: OWNER,
      provider: 'openai',
      model: 'gpt-4o',
      tokensIn: 1,
      tokensOut: 1,
    });

    const txInsert = insertCalls.find((c) => c.table === 'transactions');
    expect(txInsert?.values.toDid).toBe('did:imajin:openai-connector');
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

  it('a recordInferenceUsage direct row plus its own full receipt remains one unchanged row', async () => {
    const pg = new PGlite();
    try {
      const baseline = readFileSync(new URL('../../../../../../migrations/0001_kernel_baseline.sql', import.meta.url), 'utf8');
      const table = baseline.match(/CREATE TABLE usage\.incurred \([\s\S]*?\n\);/)?.[0];
      await pg.exec(`CREATE SCHEMA usage; ${table} ALTER TABLE usage.incurred ADD PRIMARY KEY (id);`);
      const migration = readFileSync(new URL('../../../../../../migrations/0247_inference_turn_speaker.sql', import.meta.url), 'utf8');
      await pg.exec(migration);
      await pg.exec(migration); // Forward migration is safe to repeat.
      await recordInferenceUsage({
        principalDid: OWNER, agentDid: 'did:imajin:delegated', provider: 'xai', model: 'grok-4',
        tokensIn: 100, tokensOut: 50,
      });
      await flushMicrotasks();
      const row = insertCalls.find(call => call.table === 'usageIncurred')!.values;
      await pg.query(`INSERT INTO usage.incurred
        (id, principal_did, source, resource, provider, model, agent_did, cost_usd)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [row.id, row.principalDid, row.source, row.resource, row.provider, row.model, row.agentDid, row.costUsd]);
      const before = await pg.query('SELECT * FROM usage.incurred');
      projectionSql.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.reduce((result, part, index) => result + (index ? `$${index}` : '') + part, '');
        return (await pg.query(text, values)).rows;
      });
      const [type, published] = mockPublish.mock.calls[0];
      await usageProjectionReactor({ ...published, type } as BusEvent, {});
      expect(await pg.query('SELECT * FROM usage.incurred')).toEqual(before);
      expect(before.rows).toHaveLength(1);
      expect(insertCalls.map(call => call.table)).toEqual(['transactions', 'balanceRollups', 'usageIncurred']);
    } finally {
      await pg.close();
    }
  }, 30_000);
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
