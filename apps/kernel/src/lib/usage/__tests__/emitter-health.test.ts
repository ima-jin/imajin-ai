import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ client: vi.fn() }));
vi.mock('@imajin/db', () => ({ getClient: () => h.client }));
import { readEmitterHealth, projectEmitterHealth, type EmitterEvidence } from '../emitter-health';

const NOW = new Date('2026-10-27T12:00:00.000Z');
const emitter = { source: 'adapter:warp', status: 'active' };
const empty: EmitterEvidence = { lastRowAt: null, rows24h: 0, sessions: [], sourceActivity24h: 0, lastError: null };
let pg: PGlite;
beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE SCHEMA usage; CREATE SCHEMA kernel; CREATE SCHEMA registry;
    CREATE TABLE usage.incurred(principal_did text, source text, session_id text, created_at timestamptz);
    CREATE TABLE kernel.event_subscription_log(subject_did text, event_type text, occurred_at timestamptz);
    CREATE TABLE kernel.loops(principal text, loop_id text, refs jsonb);
    CREATE TABLE kernel.loop_events(principal text, type text, payload jsonb);
    CREATE TABLE registry.logs(created_at timestamptz, source text, level text, message text, metadata jsonb);
  `);
  h.client.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.reduce((text, part, i) => text + (i ? `$${i}` : '') + part, '');
    return (await pg.query(query, values)).rows;
  });
}, 30_000);
afterAll(async () => { await pg.close(); });

describe('emitter health projection', () => {
  it('keeps dormant coverage idle, not revoked or red, even with unmatched history and activity', () => {
    expect(projectEmitterHealth({ ...emitter, status: 'dormant' }, {
      ...empty, sessions: [{ sessionId: null, rows: 2 }], sourceActivity24h: 5,
    }, new Set())).toMatchObject({ health: 'idle', reasons: [], rows7d: 2, joinRate7d: 0 });
  });

  it('is idle, not red, for a source without activity or rows; unknown activity is not invented', () => {
    expect(projectEmitterHealth(emitter, empty, new Set()).health).toBe('idle');
    expect(projectEmitterHealth(emitter, { ...empty, sourceActivity24h: null }, new Set()).health).toBe('unknown');
  });
  it('does not alert on a revoked emitter', () => {
    expect(projectEmitterHealth({ ...emitter, status: 'revoked' }, { ...empty, sourceActivity24h: 1 }, new Set()).health).toBe('revoked');
  });
  it('weights joins by rows, includes missing sessions, and accepts exactly 90%', () => {
    const evidence = { ...empty, rows24h: 100, sessions: [{ sessionId: 'joined', rows: 90 }, { sessionId: null, rows: 10 }] };
    expect(projectEmitterHealth(emitter, evidence, new Set())).toMatchObject({ health: 'green', joinRate7d: 0.9 });
    expect(projectEmitterHealth(emitter, { ...evidence, sessions: [{ sessionId: 'joined', rows: 89 }, { sessionId: 'lost', rows: 11 }] }, new Set(['lost'])))
      .toMatchObject({ health: 'red', joinRate7d: 0.89 });
  });
});

describe('emitter health SQL and registry join', () => {
  it('reproduces #3133: 90 dispatches and no usage turn adapter:warp red within a day, with the sweep error', async () => {
    await pg.query(`INSERT INTO kernel.event_subscription_log SELECT 'broken', 'warp.agent.dispatched', $1::timestamptz FROM generate_series(1,90)`, [NOW.toISOString()]);
    await pg.query(`INSERT INTO registry.logs VALUES ($1,'app','warn','Warp lifecycle usage roots unavailable; next sweep will retry','{}')`, [NOW.toISOString()]);
    const [result] = await readEmitterHealth('broken', [emitter], undefined, NOW);
    expect(result).toMatchObject({ health: 'red', sourceActivity24h: 90, rows7d: 0, rows24h: 0, lastRowAt: null, joinRate7d: null,
      lastError: { at: NOW.toISOString(), message: 'Sweep or ingest failed (see operator logs)' } });
    expect(result.reasons).toEqual(['No rows in 24h despite source activity']);
  });
  it('healthy fixture stays green, excludes other principals/sources, old and future rows, and joins signed aliases', async () => {
    await pg.exec(`
      INSERT INTO usage.incurred VALUES
        ('healthy','adapter:warp','run','2026-10-27T11:00:00Z'),
        ('healthy','adapter:warp','alias','2026-10-26T12:00:00Z'),
        ('healthy','adapter:warp','old','2026-10-20T11:59:59Z'),
        ('healthy','adapter:warp','future','2026-10-27T12:00:01Z'),
        ('other','adapter:warp','missing','2026-10-27T11:00:00Z'),
        ('healthy','other-source','missing','2026-10-27T11:00:00Z');
      INSERT INTO kernel.loops VALUES ('healthy','loop','{"runId":"run"}');
      INSERT INTO kernel.loop_events VALUES ('healthy','loop.progress','{"refs":{"runId":"alias"}}');
      INSERT INTO registry.logs VALUES ('2026-10-27T12:00:00Z','app','error','private detail',
        '{"source":"adapter:warp","principalDid":"other"}');
    `);
    const [result] = await readEmitterHealth('healthy', [emitter], undefined, NOW);
    expect(result).toMatchObject({ health: 'green', rows7d: 2, rows24h: 2, joinRate7d: 1, lastRowAt: '2026-10-27T11:00:00.000Z' });
    expect(JSON.stringify(result)).not.toContain('private detail');
  });
  it('does not let another principal’s loop claim this principal’s row', async () => {
    await pg.exec(`
      INSERT INTO usage.incurred VALUES ('unjoined','adapter:warp','foreign-run','2026-10-27T11:00:00Z');
      INSERT INTO kernel.loops VALUES ('other','foreign-loop','{"runId":"foreign-run"}');
    `);
    expect((await readEmitterHealth('unjoined', [emitter], undefined, NOW))[0]).toMatchObject({ health: 'red', joinRate7d: 0 });
  });
  it('keeps all-time lastRowAt while ignoring old rows/activity and reports unknown activity for uninstrumented sources', async () => {
    await pg.exec(`
      INSERT INTO usage.incurred VALUES ('idle','adapter:warp','old','2026-10-01T00:00:00Z');
      INSERT INTO kernel.event_subscription_log VALUES ('idle','warp.agent.dispatched','2026-10-26T11:59:59Z');
    `);
    const [idle, unknown] = await readEmitterHealth('idle', [emitter, { source: 'adapter:other', status: 'active' }], undefined, NOW);
    expect(idle).toMatchObject({ health: 'idle', rows7d: 0, lastRowAt: '2026-10-01T00:00:00.000Z' });
    expect(unknown).toMatchObject({ health: 'unknown', sourceActivity24h: null });
  });
  it('exposes only a bounded generic error from owner-scoped ingest logs', async () => {
    await pg.exec(`INSERT INTO registry.logs VALUES ('2026-10-27T11:00:00Z','app','error','private-error-detail',
      '{"source":"adapter:other","principalDid":"ingest"}')`);
    const [result] = await readEmitterHealth('ingest', [{ source: 'adapter:other', status: 'active' }], undefined, NOW);
    expect(result.lastError?.at).toBe('2026-10-27T11:00:00.000Z');
    expect(JSON.stringify(result)).not.toContain('private-error-detail');
  });
  it('returns no emitter data for an empty registry', async () => {
    expect(await readEmitterHealth('nobody', [], undefined, NOW)).toEqual([]);
  });
});
