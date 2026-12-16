import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECTION_REQUEST_SCOPE, deliverConnectionRequestEmail, sanitizeConnectionRequestData } from '../connection-request-email';

const mocks = vi.hoisted(() => ({ begin: vi.fn(), sign: vi.fn() }));
vi.mock('@imajin/db', () => ({ getClient: () => ({ begin: mocks.begin }) }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: mocks.sign }));

const pg = new PGlite();
const migration = readFileSync('migrations/0248_notification_email_attempts.sql', 'utf8');
const recipientDid = 'did:imajin:recipient';
const fromDid = 'did:imajin:sender';
const pool = { inFlight: 0 };
let failOutcome = false;
let failClaim = false;

beforeAll(async () => {
  await pg.exec(`
    CREATE SCHEMA auth; CREATE SCHEMA notify;
    CREATE TABLE auth.credentials (id text, did text, type text, value text, verified_at timestamptz);
    CREATE TABLE notify.notifications (id text PRIMARY KEY, recipient_did text, scope text,
      data jsonb, channels_sent text[], created_at timestamptz DEFAULT now());
  `);
  await pg.exec(migration);
  await pg.exec(migration); // The forward migration is idempotent.
});
afterAll(async () => pg.close());
beforeEach(async () => {
  vi.clearAllMocks();
  failOutcome = false;
  failClaim = false;
  await pg.exec('TRUNCATE auth.credentials, notify.notifications, notify.email_attempts');
  await pg.query("INSERT INTO auth.credentials VALUES ('email', $1, 'email', 'recipient@example.com', now())", [recipientDid]);
  await pg.query(`INSERT INTO notify.notifications (id, recipient_did, scope, data, channels_sent)
    VALUES ('ntf_request', $1, $2, $3::jsonb, ARRAY['inapp'])`,
  [recipientDid, CONNECTION_REQUEST_SCOPE, JSON.stringify({ fromDid })]);
  mocks.sign.mockImplementation(async (input) => {
    expect(pool.inFlight).toBe(0);
    return { ...input, signature: 'fixture-signature' };
  });
  // PGlite serializes transactions. The adapter models checked-out pool slots;
  // actual credential, claim, dedupe and outcome SQL executes in PostgreSQL WASM.
  mocks.begin.mockImplementation(async (isolation, callback) => {
    expect(isolation).toBe('isolation level read committed');
    return pg.transaction(async tx => {
      pool.inFlight++;
      try {
        return await callback({ unsafe: async (sql: string, values: unknown[]) => {
          if (sql.includes('pg_advisory_xact_lock')) return [];
          if (failClaim && sql.includes('INSERT INTO notify.email_attempts')) throw new Error('claim unavailable');
          if (failOutcome && sql.includes('UPDATE notify.notifications')) throw new Error('outcome unavailable');
          return (await tx.query(sql, values)).rows;
        } });
      } finally { pool.inFlight--; }
    });
  });
});

function send(overrides: Partial<Parameters<typeof deliverConnectionRequestEmail>[0]> = {}) {
  return deliverConnectionRequestEmail({
    recipientDid, fromDid, notificationId: 'ntf_request',
    deliver: async () => ({ delivered: true, emailResolved: true }), ...overrides,
  });
}
async function states() {
  return (await pg.query<{ state: string }>('SELECT state FROM notify.email_attempts ORDER BY created_at')).rows.map(row => row.state);
}

describe('connection request committed email claims', () => {
  it.each([86_399_000, 86_401_000])('preserves the rolling 24h allowance at age %i', async age => {
    await pg.query(`INSERT INTO notify.notifications VALUES ('prior', $1, $2, $3::jsonb,
      ARRAY['email'], clock_timestamp() - $4::double precision * interval '1 millisecond')`,
    [recipientDid, CONNECTION_REQUEST_SCOPE, JSON.stringify({ fromDid }), age]);
    const deliver = vi.fn(async () => ({ delivered: true, emailResolved: true }));
    await send({ deliver });
    expect(deliver).toHaveBeenCalledTimes(age < 86_400_000 ? 0 : 1);
  });

  it('commits and releases every pool slot while SMTP hangs, including concurrent retries', async () => {
    let finish!: (value: { delivered: boolean; emailResolved: boolean }) => void;
    const smtp = new Promise<{ delivered: boolean; emailResolved: boolean }>(resolve => { finish = resolve; });
    let started!: () => void;
    const sending = new Promise<void>(resolve => { started = resolve; });
    const deliver = vi.fn(() => {
      expect(pool.inFlight).toBe(0);
      started();
      return smtp;
    });
    const pending = send({ deliver });
    await sending;
    expect(pool.inFlight).toBe(0);
    expect(await states()).toEqual(['pending']);
    expect(await send({ deliver, notificationId: 'ntf_second' })).toMatchObject({
      delivered: false, retryable: false, deliveredMayHaveOccurred: true,
    });
    expect(pool.inFlight).toBe(0);
    finish({ delivered: true, emailResolved: true });
    await pending;
    expect(deliver).toHaveBeenCalledOnce();
    expect(await states()).toEqual(['sent']);
    const { rows } = await pg.query<{ channels_sent: string[] }>('SELECT channels_sent FROM notify.notifications');
    expect(rows[0].channels_sent).toEqual(['inapp', 'email']);
  });

  it('serializes simultaneous claims and never resends a successful notification even after 24h', async () => {
    const deliver = vi.fn(async () => ({ delivered: true, emailResolved: true }));
    await Promise.all([send({ deliver }), send({ deliver })]);
    await pg.exec("UPDATE notify.notifications SET created_at = now() - interval '25 hours'");
    await send({ deliver });
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('retains a failed attempt and retries after commit without consuming the successful quota', async () => {
    await send({ deliver: async () => ({ delivered: false, emailResolved: true }) });
    expect(await send()).toMatchObject({ delivered: true });
    expect(await states()).toEqual(['failed', 'sent']);
    const { rows } = await pg.query<{ claim_attestation: unknown; outcome_attestation: unknown }>('SELECT * FROM notify.email_attempts');
    for (const row of rows) {
      expect(row.claim_attestation).toHaveProperty('signature');
      expect(row.outcome_attestation).toHaveProperty('signature');
      expect(JSON.stringify(row)).not.toContain('@example.com');
    }
  });

  it.each(['throw', 'ambiguous', 'outcome', 'signing'])('never retries an uncertain %s outcome', async kind => {
    failOutcome = kind === 'outcome';
    if (kind === 'signing') mocks.sign.mockResolvedValueOnce({ signature: 'claim' }).mockRejectedValueOnce(new Error('signing unavailable'));
    const deliver = vi.fn(async () => {
      if (kind === 'throw') throw new Error('SMTP response lost');
      if (kind === 'ambiguous') return { delivered: false, emailResolved: true, retryable: false as const, deliveredMayHaveOccurred: true as const };
      return { delivered: true, emailResolved: true };
    });
    expect(await send({ deliver })).toMatchObject({ retryable: false, deliveredMayHaveOccurred: true });
    failOutcome = false;
    expect(await send({ deliver })).toMatchObject({ retryable: false });
    expect(deliver).toHaveBeenCalledOnce();
    expect(await states()).toEqual([kind === 'outcome' || kind === 'signing' ? 'pending' : 'uncertain']);
  });

  it.each([
    ['did:imajin:other', fromDid, CONNECTION_REQUEST_SCOPE, ['email']],
    [recipientDid, 'did:imajin:other', CONNECTION_REQUEST_SCOPE, ['email']],
    [recipientDid, fromDid, 'another-scope', ['email']],
    [recipientDid, fromDid, CONNECTION_REQUEST_SCOPE, ['inapp']],
  ])('isolates legacy quota for %s / %s / %s / %j', async (recipient, sender, scope, channels) => {
    await pg.query(`INSERT INTO notify.notifications VALUES ('prior', $1, $2, $3::jsonb, $4, now())`,
      [recipient, scope, JSON.stringify({ fromDid: sender }), channels]);
    expect(await send()).toMatchObject({ delivered: true });
  });

  it('does not send or claim when claim signing fails', async () => {
    mocks.sign.mockRejectedValueOnce(new Error('signing unavailable'));
    const deliver = vi.fn();
    await expect(send({ deliver })).rejects.toThrow('signing unavailable');
    expect(deliver).not.toHaveBeenCalled();
    expect(mocks.begin).not.toHaveBeenCalled();
  });

  it('never reclaims an old pending attempt, and never blocks a different sender', async () => {
    await pg.query(`INSERT INTO notify.email_attempts
      (id, notification_id, recipient_did, from_did, claim_attestation, created_at)
      VALUES ('abandoned', 'previous', $1, $2, '{}', now() - interval '25 hours')`, [recipientDid, fromDid]);
    expect(await send()).toMatchObject({ retryable: false });
    expect(await send({ fromDid: 'did:imajin:other' })).toMatchObject({ delivered: true });
  });

  it('rejects invalid attempt state in the idempotent migration', async () => {
    await expect(pg.exec(`INSERT INTO notify.email_attempts
      (id, notification_id, recipient_did, from_did, claim_attestation, state)
      VALUES ('invalid', 'ntf', 'did:recipient', 'did:sender', '{}', 'invalid')`)).rejects.toThrow();
  });

  it('does not send when the claim transaction rolls back', async () => {
    failClaim = true;
    const deliver = vi.fn();
    await expect(send({ deliver })).rejects.toThrow('claim unavailable');
    expect(deliver).not.toHaveBeenCalled();
    expect(await states()).toEqual([]);
  });

  it.each(['absent', 'unverified'])('does not claim or send for an %s credential', async kind => {
    await pg.exec(kind === 'absent' ? 'TRUNCATE auth.credentials' : 'UPDATE auth.credentials SET verified_at = NULL');
    const deliver = vi.fn();
    expect(await send({ deliver })).toBeNull();
    expect(deliver).not.toHaveBeenCalled();
    expect(await states()).toEqual([]);
  });

  it.each([undefined, '', 123, 'not-a-did'])('skips invalid sender %s', async invalid => {
    expect(await send({ fromDid: invalid })).toBeNull();
    expect(mocks.begin).not.toHaveBeenCalled();
  });
  it('skips invalid recipient', async () => {
    expect(await send({ recipientDid: 'invalid' })).toBeNull();
    expect(mocks.begin).not.toHaveBeenCalled();
  });
  it('preserves other scopes but strips connection payload email', () => {
    const data = { email: 'untrusted@example.com', fromDid };
    expect(sanitizeConnectionRequestData('legacy', data)).toBe(data);
    expect(sanitizeConnectionRequestData(CONNECTION_REQUEST_SCOPE, data)).toEqual({ fromDid });
  });
});
