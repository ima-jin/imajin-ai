import { expect, it } from 'vitest';
import { githubConnectionBinding } from '../connection-binding';

const audience = (value: unknown) => ({ type: 'dids', values: [value] });
it.each([
  ['github-pat', 'pat'], ['github-connection', 'oauth'], ['github-installation', 'installation'],
])('accepts one exact %s credential selector without interpreting GitHub permissions', (prefix, credential) => {
  const targetDid = `did:imajin:${prefix}:work`;
  expect(githubConnectionBinding(audience(targetDid))).toEqual({ credential, label: 'work', targetDid });
});
it.each([
  undefined, null, [], {}, { type: 'all' }, { type: 'dids', values: [] },
  { type: 'dids', values: ['did:imajin:github-installation:work', 'did:imajin:github-connection:work'] },
  audience(123), audience('did:imajin:github-connector'),
  audience('did:imajin:github-installation:'), audience('did:imajin:github-installation:../work'),
  audience('did:imajin:github-connection:UPPER'), audience(`did:imajin:github-connection:${'x'.repeat(65)}`),
])('rejects ambiguous, unbound or malformed connection selection %#', value => {
  expect(githubConnectionBinding(value)).toBeNull();
});
