import { vi } from 'vitest';

export const NODE_DID = 'did:imajin:rotation-node';

/** A transactional postgres tagged-template fake: inputs stay out of assertions. */
export function announcementDatabase(publicKey) {
  const state = {
    config: [{ imajin_did: NODE_DID, did: 'did:dfos:separate-relay' }],
    identities: [{ public_key: publicKey, scope: 'actor', subtype: 'node', key_roles: null, suspended_at: null }],
    chains: [],
    credentials: [],
    updateCount: 1,
    readback: undefined,
    failQuery: undefined,
    committed: false,
    rolledBack: false,
  };
  const calls = [];
  const tx = vi.fn(async (strings, ...values) => {
    const query = strings.join('?').replace(/\s+/g, ' ').trim();
    calls.push({ query, values });
    if (state.failQuery && query.includes(state.failQuery)) throw new Error('simulated query failure');
    if (query.includes('FROM relay.relay_config')) return state.config;
    if (query.includes('scope, subtype')) return state.identities;
    if (query.includes('FROM auth.identity_chains')) return state.chains;
    if (query.includes('FROM auth.credentials')) return state.credentials;
    if (query.startsWith('UPDATE auth.identities')) {
      state.identities[0].public_key = values[0];
      return Array.from({ length: state.updateCount }, () => ({ id: values[1] }));
    }
    if (query.startsWith('SELECT public_key FROM auth.identities')) {
      return state.readback ?? [{ public_key: state.identities[0].public_key }];
    }
    throw new Error('Unexpected query');
  });
  const sql = {
    end: vi.fn(),
    begin: vi.fn(async (callback) => {
      const before = structuredClone(state.identities);
      try {
        const result = await callback(tx);
        state.committed = true;
        return result;
      } catch (error) {
        state.identities = before;
        state.rolledBack = true;
        throw error;
      }
    }),
  };
  return { sql, state, calls, updates: () => calls.filter(({ query }) => query.startsWith('UPDATE')) };
}
