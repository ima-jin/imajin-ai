import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  inventoryView, parseConnection, POLL_INTERVAL_MS, projectDevices, STALE_INTERVALS, validateEvents, verifyWebhook,
} from '../protocol';
import { connectionInput, personal, stateAt, tagged, unselected } from './fixtures';

describe('connection validation', () => {
  it('separates credentials from public config and deduplicates opt-ins', () => {
    const input = connectionInput();
    const parsed = parseConnection({ ...input, tags: ['tag:jin', 'tag:jin'] });
    expect(parsed.config).toEqual({ tailnet: input.tailnet, tags: ['tag:jin'] });
    expect(Object.keys(parsed.credential).sort()).toEqual(['clientId', 'clientSecret', 'webhookSecret']);
  });
  it.each([
    ['null', () => null], ['array', () => []], ['primitive', () => 'text'],
    ['unknown field', () => ({ ...connectionInput(), token: 'unsupported' })],
    ...['', 'https://tailnet.test', '../tailnet', 'x'.repeat(254), '-'].map(tailnet =>
      [`tailnet ${tailnet.length}`, () => ({ ...connectionInput(), tailnet })] as const),
    ...[[], ['*'], ['tag:*'], ['jin'], [42], Array(33).fill('tag:jin'), ['tag:' + 'x'.repeat(100)]].map(tags =>
      [`tags ${JSON.stringify(tags).slice(0, 40)}`, () => ({ ...connectionInput(), tags })] as const),
    ...['', 'with spaces', 'x'.repeat(257)].map(clientId =>
      [`clientId ${clientId.length}`, () => ({ ...connectionInput(), clientId })] as const),
    ...['', 'tskey-api-personal-token-not-supported', 'tskey-client-', 'x'.repeat(2049)].map(clientSecret =>
      [`clientSecret ${clientSecret.length}`, () => ({ ...connectionInput(), clientSecret })] as const),
    ...['', ' leading-space', 'x'.repeat(2049)].map(webhookSecret =>
      [`webhookSecret ${webhookSecret.length}`, () => ({ ...connectionInput(), webhookSecret })] as const),
  ])('rejects %s', (_name, input) => {
    expect(() => parseConnection((input as () => unknown)())).toThrow();
  });
});

describe('tagged-only inventory', () => {
  it('excludes personal, untagged, missing-tag and differently tagged devices before projection', () => {
    const devices = projectDevices({ devices: [personal, unselected, { hostname: 'private' }, tagged] }, ['tag:jin']);
    expect(devices).toHaveLength(1);
    expect(devices[0]).toEqual({
      id: tagged.id, hostname: tagged.hostname, addresses: tagged.addresses, tags: tagged.tags,
      os: tagged.os, online: true, lastSeen: tagged.lastSeen, expires: tagged.expires, keyExpiryDisabled: false,
    });
    expect(JSON.stringify(devices)).not.toMatch(/private|not-projected|example.test/);
  });
  it('matches any explicitly selected tag, never a prefix or wildcard', () => {
    expect(projectDevices({ devices: [tagged, unselected] }, ['tag:jin', 'tag:other'])).toHaveLength(2);
    expect(projectDevices({ devices: [tagged] }, ['tag:ji'])).toEqual([]);
    expect(projectDevices({ devices: [tagged] }, [])).toEqual([]);
  });
  it('does not infer online from lastSeen and handles absent/invalid optional provider dates', () => {
    expect(projectDevices({ devices: [{ ...tagged, connectedToControl: undefined, lastSeen: 'bad', expires: null, keyExpiryDisabled: true }] }, ['tag:jin'])[0])
      .toMatchObject({ online: null, lastSeen: null, expires: null, keyExpiryDisabled: true });
    expect(projectDevices({ devices: [{ ...tagged, connectedToControl: false }] }, ['tag:jin'])[0].online).toBe(false);
  });
  it.each([
    null, {}, { devices: null }, { devices: [null] },
    ...[{ id: '' }, { hostname: '' }, { os: null }, { addresses: ['not-an-ip'] },
      { addresses: null }, { tags: ['tag:jin', 42] }].map(change => ({ devices: [{ ...tagged, ...change }] })),
  ])('refuses malformed provider data instead of persisting a partial snapshot', value => {
    expect(() => projectDevices(value, ['tag:jin'])).toThrow();
  });
});

describe('webhook protocol', () => {
  const now = 1_800_000_000_000;
  const secret = randomBytes(32).toString('hex');
  const body = JSON.stringify([{ tailnet: 'veteze.github', type: 'nodeCreated', version: 1 }]);
  const signature = (data = body, time = now / 1000) =>
    `t=${time},v1=${createHmac('sha256', secret).update(`${time}.${data}`).digest('hex')}`;
  it('accepts official timestamp dot raw-body HMAC', () => {
    expect(verifyWebhook(body, signature(), secret, now)).toBe(true);
  });
  it.each([null, '', 't=bad,v1=abc', 'v1=abc,t=1', 't=1,v2=abc', 't=1,v1=0', 't=1,t=2,v1=abc'])('rejects malformed header %s', header => {
    expect(verifyWebhook(body, header, secret, now)).toBe(false);
  });
  it('refuses tampering, wrong-principal secret, old and future deliveries', () => {
    expect(verifyWebhook(body + ' ', signature(), secret, now)).toBe(false);
    expect(verifyWebhook(body, signature(), randomBytes(32).toString('hex'), now)).toBe(false);
    expect(verifyWebhook(body, signature(body, now / 1000 - 301), secret, now)).toBe(false);
    expect(verifyWebhook(body, signature(body, now / 1000 + 301), secret, now)).toBe(false);
    expect(verifyWebhook(body, signature(body, now / 1000 - 300), secret, now)).toBe(true);
  });
  it('validates the signed tailnet and event envelope', () => {
    expect(() => validateEvents(body, 'veteze.github')).not.toThrow();
  });
  it.each(['bad', '{}', '[]', '[null]', '[{"tailnet":"other","version":1,"type":"test"}]',
    '[{"tailnet":"veteze.github","version":2,"type":"test"}]',
    '[{"tailnet":"veteze.github","version":1,"type":1}]',
    JSON.stringify(Array(101).fill({ tailnet: 'veteze.github', version: 1, type: 'test' })),
  ])('refuses invalid signed event envelopes', value => {
    expect(() => validateEvents(value, 'veteze.github')).toThrow();
  });
});

describe('freshness', () => {
  it('does not spread unknown stored metadata into the read response', () => {
    const state = { ...stateAt(), clientSecret: connectionInput().clientSecret };
    expect(inventoryView(state)).not.toHaveProperty('clientSecret');
  });
  it('is stale after exactly N missed intervals even without a running poller', () => {
    const state = stateAt();
    const now = Date.parse(state.lastSuccessAt!);
    expect(inventoryView(state, now + POLL_INTERVAL_MS * STALE_INTERVALS - 1).stale).toBe(false);
    expect(inventoryView(state, now + POLL_INTERVAL_MS * STALE_INTERVALS).stale).toBe(true);
    expect(inventoryView({ ...state, connected: false }, now).stale).toBe(true);
    expect(inventoryView({ ...state, lastSuccessAt: null }, now).stale).toBe(true);
    expect(inventoryView(undefined, now)).toMatchObject({ stale: true, devices: [], pollIntervalSeconds: 900, staleAfterMissedIntervals: 3 });
  });
});
