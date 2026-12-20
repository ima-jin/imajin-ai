import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { state } = vi.hoisted(() => ({
  state: {
    vault: new Map<string, string>(),
    principal: 'did:imajin:billing-owner',
    client: null as unknown as import('@electric-sql/pglite').PGlite,
  },
}));
vi.mock('@/src/db', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const { pgSchema, text, jsonb } = await import('drizzle-orm/pg-core');
  const usage = await import('@/src/db/schemas/usage');
  const channelLinks = pgSchema('auth').table('channel_links', {
    did: text('did'), channel: text('channel'), appDid: text('app_did'),
    status: text('status'), scopes: jsonb('scopes'),
  });
  const connectors = pgSchema('kernel').table('connectors', {
    ownerDid: text('owner_did'), provider: text('provider'), purpose: text('purpose'),
    channel: text('channel'), connectorDid: text('connector_did'), slot: text('slot'),
    status: text('status'), scopes: jsonb('scopes'),
  });
  state.client = new PGlite();
  return { db: drizzle(state.client), channelLinks, connectors, ...usage };
});

vi.mock('@imajin/db', () => {
  const sql = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((query, part, i) => query + (i ? `$${i}` : '') + part, '');
    const params = values.map(value => value instanceof Date ? value.toISOString() : value);
    return (await state.client.query(text, params)).rows;
  }, { json: (value: unknown) => JSON.stringify(value) });
  return { getClient: () => sql };
});
vi.mock('@/src/lib/vault', () => ({
  sealAndStoreV2: async (field: string, value: string) => { state.vault.set(field, value); },
  sealAndStore: vi.fn(),
  loadAndUnseal: async (field: string) => state.vault.get(field),
  vaultFieldStatus: async (field: string) => state.vault.has(field) ? 'ready' : 'absent',
  revokeVaultDelegationGrantsForConnector: vi.fn(),
}));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({
  recordConnectorRegistration: vi.fn(), revokeConnectorRegistration: vi.fn(),
}));
vi.mock('@/src/lib/notify/connector-events', () => ({
  notifyConnectorCredentialSealed: vi.fn(), notifyConnectorCredentialUnsealed: vi.fn(),
}));
vi.mock('@/src/lib/kernel/connector-owner-did', () => ({
  resolveConnectorOwnerDid: async () => ({ ok: true, ownerDid: state.principal }),
}));
vi.mock('@imajin/auth', () => ({
  resolveEffectiveDid: async () => ({ ok: true, effectiveDid: state.principal }),
}));
vi.mock('@/src/cron/auth', () => ({ requireCronAuth: async () => null }));
vi.mock('@/src/lib/kernel/cors', () => ({ corsHeaders: () => ({}), corsOptions: vi.fn() }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

// Keep the sweep, credential gate, SQL upsert and reconciliation real. Only the
// remote billing API is substituted, so no live credentials/network are needed.
vi.mock('../anthropic', () => ({
  createAnthropicBilledUsageReader: () => ({
    fetch: async () => [{ model: 'fixture-anthropic-model', tokensIn: 10, tokensOut: 2, billedUsd: 3, raw: {} }],
  }),
}));
vi.mock('../openai', () => ({
  createOpenAIBilledUsageReader: () => ({
    fetch: async () => [{ model: 'fixture-openai-model', tokensIn: 20, tokensOut: 4, billedUsd: 5, raw: {} }],
  }),
}));

import { GET as cron } from '@/app/api/cron/usage-billed-ingest/route';
import { GET as reconciliation } from '@/app/usage/api/reconciliation/route';
import { POST as sealAnthropic } from '@/app/anthropic/api/billing-key/route';
import { POST as sealOpenai } from '@/app/openai/api/billing-key/route';
import { POST as sealWarp } from '@/app/warp/api/billing-key/route';
import { POST as sealKimi } from '@/app/moonshot/api/billing-key/route';
import { settledStatementWindows, KIMI_OFFSET_MS } from '../statement-periods';
import { runBilledUsageIngestion } from '../ingest-job';

beforeAll(async () => {
  await state.client.exec(`
    CREATE SCHEMA auth; CREATE SCHEMA usage; CREATE SCHEMA registry; CREATE SCHEMA kernel;
    CREATE TABLE kernel.connectors (
      owner_did text, provider text, purpose text, channel text,
      connector_did text, slot text, status text, scopes jsonb
    );
    CREATE TABLE registry.node_config (key text, value jsonb);
    CREATE TABLE auth.channel_links (did text, channel text, app_did text, status text, scopes jsonb);
    CREATE TABLE usage.billed (
      id text PRIMARY KEY, principal_did text, provider text, period_start timestamptz,
      period_end timestamptz, granularity text, model text, tokens_in bigint,
      tokens_out bigint, billed_usd numeric, raw jsonb, fetched_at timestamptz,
      source text NOT NULL DEFAULT 'api'
    );
    CREATE UNIQUE INDEX billed_period ON usage.billed
      (principal_did, provider, period_start, granularity, COALESCE(model, ''));
    CREATE TABLE usage.incurred (
      principal_did text, provider text, model text, created_at timestamptz,
      tokens_in integer, tokens_out integer, cost_usd numeric
    );
    INSERT INTO auth.channel_links VALUES
      ('did:imajin:billing-owner', 'anthropic', 'did:imajin:anthropic-connector', 'active', '["anthropic:billing"]'),
      ('did:imajin:billing-owner', 'openai', 'did:imajin:openai-connector', 'active', '["openai:billing"]');
    INSERT INTO kernel.connectors
      SELECT did, channel, 'billing', channel, app_did, 'primary', status, scopes
      FROM auth.channel_links;
  `);
}, 30_000);
afterAll(async () => { await state.client.close(); });

describe('billing seal acceptance (#3136)', () => {
  it('stops skipping after UI-route sealing, writes source=api and returns daily/model drift', async () => {
    state.principal = 'did:imajin:billing-owner';
    const request = () => new NextRequest('https://kernel.test/api/cron/usage-billed-ingest');
    const before = await (await cron(request())).json();
    expect(before.results).toEqual([]);

    for (const seal of [sealAnthropic, sealOpenai]) {
      const response = await seal(new NextRequest('https://kernel.test/billing-key', {
        method: 'POST', body: JSON.stringify({ token: 'fixture-not-a-provider-key' }),
      }));
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ sealed: true });
    }
    const after = await (await cron(request())).json();
    expect(after.failures).toEqual([]);
    expect(after.results).toHaveLength(4);
    expect(after.results.every((result: { rowsWritten: number }) => result.rowsWritten === 1)).toBe(true);
    const billed = await state.client.query<{ provider: string; source: string }>("SELECT provider, source FROM usage.billed WHERE provider IN ('anthropic', 'openai')");
    expect(billed.rows).toHaveLength(4);
    expect(billed.rows.every(row => row.source === 'api')).toBe(true);

    await state.client.exec(`
      INSERT INTO usage.incurred
      SELECT principal_did, provider, model, period_start, 10, 2, billed_usd - 1
      FROM usage.billed WHERE granularity = 'day' AND provider IN ('anthropic', 'openai');
    `);
    const result = await reconciliation(new NextRequest('https://kernel.test/usage/api/reconciliation'));
    expect(result.status).toBe(200);
    const { rows } = await result.json();
    expect(rows).toHaveLength(2); // month buckets must not double-count the day
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'anthropic', model: 'fixture-anthropic-model', billedUsd: 3, driftUsd: 1 }),
      expect.objectContaining({ provider: 'openai', model: 'fixture-openai-model', billedUsd: 5, driftUsd: 1 }),
    ]));
    expect(rows.every((row: { date: string }) => /^\d{4}-\d{2}-\d{2}$/.test(row.date))).toBe(true);
    await cron(request());
    expect((await state.client.query("SELECT id FROM usage.billed WHERE provider IN ('anthropic', 'openai')")).rows).toHaveLength(4);
    state.principal = 'did:imajin:other-owner';
    expect(await (await reconciliation(new NextRequest('https://kernel.test/usage/api/reconciliation'))).json()).toEqual({ rows: [] });
  }, 30_000);
});

describe('Warp and Kimi last-full-month acceptance (#3137)', () => {
  it('never uses a sealed billing key without its own billing grant', async () => {
    state.principal = 'did:imajin:no-billing-grant';
    for (const seal of [sealWarp, sealKimi]) {
      expect((await seal(new NextRequest('https://kernel.test/billing-key', {
        method: 'POST', body: JSON.stringify({ token: 'fixture-not-a-provider-key' }),
      }))).status).toBe(201);
    }
    expect(state.vault.has(`warp-billing-api-key:${state.principal}`)).toBe(true);
    expect(state.vault.has(`moonshot-billing-api-key:${state.principal}`)).toBe(true);
    expect(state.vault.has(`warp-agent-key:${state.principal}`)).toBe(false);
    expect(state.vault.has(`moonshot-api-key:${state.principal}`)).toBe(false);
    const sweep = await runBilledUsageIngestion(new Date('2026-12-13T12:00:00Z'));
    expect(sweep.results.filter(row => ['warp', 'kimi'].includes(row.provider))).toEqual([]);
  });

  it.each(['did:imajin:personal-billing', 'did:imajin:org-billing'])(
    'seals separate credentials, ingests provider statements and reconciles only %s',
    async (principal) => {
      state.principal = principal;
      const now = new Date('2026-12-13T12:00:00Z');
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        const warp = url.hostname === 'app.warp.dev';
        const start = warp ? new Date(url.searchParams.get('start_date')!) : new Date(Number(url.searchParams.get('start')));
        const end = warp ? new Date(url.searchParams.get('end_date')!) : new Date(Number(url.searchParams.get('end')));
        const dates: string[] = [];
        for (let t = start.getTime(); t < end.getTime(); t += 86_400_000) {
          dates.push(new Date(t + (warp ? 0 : KIMI_OFFSET_MS)).toISOString().slice(0, 10));
        }
        return Response.json(warp ? {
          period_list: dates,
          data: { local: { total_credits_spent: dates.map(() => 65) }, cloud: { total_credits_spent: dates.map(() => 65) } },
        } : {
          data: dates.map(date => ({ date, total_fee: 300_000, recharge_fee: 200_000, voucher_fee: 100_000, model_details: [] })),
          has_more: false, next: null,
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      try {
        for (const [provider, seal] of [['warp', sealWarp], ['moonshot', sealKimi]] as const) {
          await state.client.query('INSERT INTO auth.channel_links VALUES ($1, $2, $3, $4, $5)', [
            principal, provider, `did:imajin:${provider}-connector`, 'active', JSON.stringify([`${provider}:billing`]),
          ]);
          await state.client.query('INSERT INTO kernel.connectors VALUES ($1, $2, $3, $2, $4, $5, $6, $7)', [
            principal, provider, 'billing', `did:imajin:${provider}-connector`,
            'primary', 'active', JSON.stringify([`${provider}:billing`]),
          ]);
          // Active scope alone must never spend a dispatch/inference key.
          expect((await runBilledUsageIngestion(now)).results.filter(row =>
            row.ownerDid === principal && row.provider === (provider === 'moonshot' ? 'kimi' : provider),
          )).toEqual([]);
          const response = await seal(new NextRequest('https://kernel.test/billing-key', {
            method: 'POST', body: JSON.stringify({ token: 'fixture-not-a-provider-key', ownerDid: 'did:imajin:forged' }),
          }));
          expect(response.status).toBe(201);
          expect(await response.json()).toEqual({ sealed: true });
        }
        const sweep = await runBilledUsageIngestion(now);
        expect(sweep.failures).toEqual([]);
        const statementRows = await state.client.query<{ provider: string; source: string; total: string }>(
          `SELECT provider, source, SUM(billed_usd)::text AS total FROM usage.billed
           WHERE principal_did = $1 AND period_start < '2026-12-01' GROUP BY provider, source`, [principal],
        );
        expect(statementRows.rows).toEqual(expect.arrayContaining([
          { provider: 'warp', source: 'api', total: '60.00000000' },
          { provider: 'kimi', source: 'api', total: '90.00000000' },
        ]));
        const countBefore = (await state.client.query('SELECT id FROM usage.billed WHERE principal_did = $1', [principal])).rows.length;
        await runBilledUsageIngestion(now);
        expect((await state.client.query('SELECT id FROM usage.billed WHERE principal_did = $1', [principal])).rows).toHaveLength(countBefore);
        for (const [provider, offset] of [['warp', 0], ['kimi', KIMI_OFFSET_MS]] as const) {
          const period = settledStatementWindows(now, offset)[1];
          const url = new URL('https://kernel.test/usage/api/reconciliation');
          url.searchParams.set('provider', provider);
          url.searchParams.set('from', period.start.toISOString());
          url.searchParams.set('to', period.end.toISOString());
          const response = await reconciliation(new NextRequest(url));
          expect(response.status).toBe(200);
          const { rows } = await response.json();
          expect(rows).toHaveLength(30);
          expect(rows.every((row: { provider: string; billedUsd: number }) => row.provider === provider && row.billedUsd === (provider === 'warp' ? 2 : 3))).toBe(true);
        }
        state.principal = 'did:imajin:unrelated';
        expect(await (await reconciliation(new NextRequest('https://kernel.test/usage/api/reconciliation'))).json()).toEqual({ rows: [] });
      } finally {
        vi.unstubAllGlobals();
      }
    }, 30_000,
  );
});
