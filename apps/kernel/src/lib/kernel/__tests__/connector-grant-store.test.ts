import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withConnectorConnection } from '../connector-connection-context';

type Row = Record<string, unknown>;
type Predicate = { column: string; value: unknown } | Predicate[];
const state = vi.hoisted(() => ({
  rows: [] as Row[],
  reads: [] as unknown[],
  failure: false,
  unseal: vi.fn(),
  removed: vi.fn(),
  registry: Object.fromEntries([
    'ownerDid', 'provider', 'purpose', 'channel', 'connectorDid', 'slot', 'status', 'scopes',
  ].map(key => [key, key])),
}));
vi.mock('drizzle-orm', () => ({
  eq: (column: string, value: unknown) => ({ column, value }),
  and: (...predicates: Predicate[]) => predicates,
}));
vi.mock('@/src/db', () => ({
  connectors: state.registry,
  channelLinks: { legacy: true },
  db: {
    select: () => ({
      from: (table: unknown) => {
        state.reads.push(table);
        if (table !== state.registry) throw new Error('legacy grant read');
        const matches = (row: Row, predicate: Predicate): boolean => Array.isArray(predicate)
          ? predicate.every(part => matches(row, part))
          : row[predicate.column] === predicate.value;
        return { where: async (predicate: Predicate) => {
          if (state.failure) throw new Error('registry unavailable');
          return state.rows.filter(row => matches(row, predicate));
        } };
      },
    }),
  },
}));
vi.mock('@/src/lib/vault', () => ({
  loadAndUnseal: state.unseal, loadAndUnsealByGrantee: state.unseal,
}));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({
  recordConnectorRegistration: vi.fn(), revokeConnectorRegistration: vi.fn(),
}));
vi.mock('../connector-connection-status', () => ({ assertConnectionNotRemoved: state.removed }));
vi.mock('@/src/lib/notify/connector-events', () => ({
  notifyConnectorCredentialSealed: vi.fn(), notifyConnectorCredentialUnsealed: vi.fn(),
}));
vi.mock('../connector-offered-models', () => ({ loadOfferedModelIds: vi.fn() }));

import { createConnectorTokenPaste } from '../connector-token-paste';
import { createConnectorStaticSecret } from '../connector-static-secret';
import { createConnectorOAuth } from '../connector-oauth';
import { resolveConnectorRegistryGrant } from '../connector-grant-store';

const identity = { provider: 'example', channel: 'example', connectorDid: 'did:imajin:example-connector' };
const scope = 'example:use';
const human = 'did:imajin:human';
const org = 'did:imajin:org';
const token = createConnectorTokenPaste({ ...identity, id: 'example', displayName: 'Example' });
const secret = createConnectorStaticSecret({ ...identity, name: 'example', secretPrefix: 'example-key' });
const oauth = createConnectorOAuth({
  ...identity, name: 'example', configPrefix: 'example-config', tokenPrefix: 'example-oauth',
  authorizeUrl: 'https://example.test/authorize', tokenUrl: 'https://example.test/token',
  oauthScope: 'read', tokenAuth: 'body',
  parseConfig: () => ({ clientId: 'fixture-client' }),
  buildTokens: () => ({ accessToken: '' }), shouldRefresh: () => false,
});

function grant(ownerDid = human, patch: Row = {}): Row {
  return { ...identity, ownerDid, purpose: 'inference', slot: 'primary', status: 'active', scopes: [scope], ...patch };
}

beforeEach(() => {
  state.rows = [];
  state.reads = [];
  state.failure = false;
  state.unseal.mockReset();
  state.removed.mockReset();
});

describe.each([
  ['token-paste', token.resolveActiveGrant],
  ['static-secret', secret.resolveActiveGrant],
  ['OAuth', oauth.resolveActiveGrant],
] as const)('%s registry authority', (_name, resolve) => {
  it.each([human, org])('reads only the registry for acting owner %s', async ownerDid => {
    state.rows = [grant(ownerDid)];
    expect(await resolve(ownerDid, scope)).toBe(true);
    expect(state.reads).toEqual([state.registry]);
    expect(state.rows).toEqual([grant(ownerDid)]);
    expect(state.unseal).not.toHaveBeenCalled();
  });

  it('does not borrow personal authority when the human is acting as an org, or vice versa', async () => {
    state.rows = [grant(human)];
    expect(await resolve(org, scope)).toBe(false);
    state.rows = [grant(org)];
    expect(await resolve(human, scope)).toBe(false);
  });

  it.each([
    { provider: 'other' }, { channel: 'other' }, { connectorDid: 'did:imajin:other' },
    { purpose: 'billing' }, { slot: 'work' }, { status: 'revoked' }, { status: 'removed' },
    { scopes: ['example:other'] }, { scopes: null }, { scopes: scope }, { scopes: [] },
  ])('rejects authority outside its selector: %j', async patch => {
    state.rows = [grant(human, patch)];
    expect(await resolve(human, scope)).toBe(false);
    expect(state.reads).toEqual([state.registry]);
  });

  it('denies an absent registration without a legacy fallback', async () => {
    expect(await resolve(human, scope)).toBe(false);
    expect(state.reads).toEqual([state.registry]);
  });

  it('propagates storage failure without a legacy fallback', async () => {
    state.failure = true;
    await expect(resolve(human, scope)).rejects.toThrow('registry unavailable');
    expect(state.reads).toEqual([state.registry]);
  });

  it('honors the provider/acting-owner slot context without borrowing primary', async () => {
    state.rows = [grant(org), grant(org, { slot: 'work', scopes: ['example:other'] })];
    await withConnectorConnection('example', org, 'work', async () => {
      expect(await resolve(org, scope)).toBe(false);
      expect(await resolve(human, scope)).toBe(false);
      state.rows[1].scopes = [scope];
      expect(await resolve(org, scope)).toBe(true);
    });
  });
});

it('keeps the billing vendor and purpose independent of the credential field prefix', async () => {
  const billing = createConnectorTokenPaste({
    id: 'example-billing', provider: 'example', purpose: 'billing',
    channel: identity.channel, connectorDid: identity.connectorDid, displayName: 'Example billing',
  });
  state.rows = [grant(human)];
  expect(await billing.resolveActiveGrant(human, scope)).toBe(false);
  state.rows = [grant(human, { purpose: 'billing' })];
  expect(await billing.resolveActiveGrant(human, scope)).toBe(true);
});

it('passes an explicit OAuth slot and preserves removed-connection errors', async () => {
  state.rows = [grant(org, { slot: 'work' })];
  expect(await oauth.resolveActiveGrant(org, scope, 'work')).toBe(true);
  expect(await oauth.resolveActiveGrant(org, scope, 'primary')).toBe(false);
  state.removed.mockRejectedValueOnce(new Error('Connection removed'));
  await expect(oauth.resolveActiveGrant(org, scope, 'work')).rejects.toThrow('Connection removed');
});

it('rejects an invalid slot before any read', async () => {
  await expect(resolveConnectorRegistryGrant(identity, org, scope, '../primary')).rejects.toThrow('invalid_connection');
  expect(state.reads).toEqual([]);
});

it('keeps custody behind the grant gate for mandatory and optional credential paths', async () => {
  expect(await token.loadCredentials(org, scope)).toBeUndefined();
  await expect(token.requireGrantAndKey(org, scope)).rejects.toThrow('example_no_grant');
  await expect(secret.requireSecret(org, scope)).rejects.toThrow('example_no_grant');
  expect(state.unseal).not.toHaveBeenCalled();
});
