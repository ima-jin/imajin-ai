import { describe, expect, it } from 'vitest';
import { connectorCredentialField, isConnectorCredentialField, isPrivateCustodyField, parseConnectorCredentialField } from '../field-grammar';

describe('provider-bound org credential fields', () => {
  it.each(['did:imajin:artifact', 'did:web:artifact.example:orgs:team'])('round-trips colon-bearing holder %s', holderDid => {
    const field = connectorCredentialField('anthropic', holderDid, 'primary', 'load_1');
    expect(field.startsWith('connector:anthropic:')).toBe(true);
    expect(field.startsWith('external-mcp-key:')).toBe(false);
    expect(parseConnectorCredentialField(field)).toEqual({ provider: 'anthropic', holderDid, slot: 'primary', generation: 'load_1' });
    expect(isPrivateCustodyField(field)).toBe(true);
    expect(isConnectorCredentialField(field, 'anthropic', holderDid)).toBe(true);
    expect(isConnectorCredentialField(field, 'warp', holderDid)).toBe(false);
    expect(isConnectorCredentialField(field, 'anthropic', 'did:imajin:foreign')).toBe(false);
    expect(isConnectorCredentialField(field, 'anthropic', holderDid, 'secondary')).toBe(false);
  });
  it.each([
    ['', 'did:imajin:org', 'primary', 'load'],
    ['anthropic', 'not-a-did', 'primary', 'load'],
    ['anthropic', 'did:imajin:org', 'bad:slot', 'load'],
    ['anthropic', 'did:imajin:org', 'primary', 'bad:generation'],
  ])('rejects invalid metadata %#', (provider, did, slot, generation) => {
    expect(() => connectorCredentialField(provider, did, slot, generation)).toThrow('Invalid connector');
  });
  it.each(['x', 'connector:', 'connector:anthropic:x', 'connector:anthropic:invalid:primary:x', 'connector:anthropic:A:primary:x'])(
    'rejects malformed encoded fields %#', field => expect(parseConnectorCredentialField(field)).toBeNull(),
  );
  it('protects even malformed connector fields from generic custody routes', () => {
    expect(isPrivateCustodyField('connector:unknown')).toBe(true);
  });
});
