import { expect, it } from 'vitest';
import { isReadOnlyGraphql, isReplayableDenial } from '../fallback-denial';
const query = (value: unknown) => Buffer.from(JSON.stringify(value));
it.each(['query A {viewer{login}}', '{viewer{login}}', '# comment\nquery A {viewer{login}}'])('recognizes query-only documents %s', value => {
  expect(isReadOnlyGraphql(query({ query: value }))).toBe(true);
});
it.each([
  {}, { query: 123 }, { query: '' }, { query: 'mutation A { addComment(input:{}) { id } }' },
  { query: 'query A { viewer { login } } mutation B { write }' },
  { query: 'query A {field(arg:"#")} mutation B {write}' },
  { query: 'subscription {something}' }, { query: 'fragment X on User {login}' },
])('does not classify unknown or possibly mutating documents as safe %#', value => {
  expect(isReadOnlyGraphql(query(value))).toBe(false);
});
it('does not classify invalid JSON', () => expect(isReadOnlyGraphql(Buffer.from('invalid'))).toBe(false));
it.each([
  null, [], { errors: [null] }, { errors: [123] }, { errors: ['FORBIDDEN'] },
  { errors: [{ type: 'INTERNAL', message: 'Resource not accessible by integration' }] },
  { data: [], errors: [{ type: 'FORBIDDEN' }] },
])('fails closed on malformed GraphQL responses %#', async value => {
  expect(await isReplayableDenial(Response.json(value), true, true)).toBe(false);
});
it('returns malformed and oversized responses untouched', async () => {
  for (const body of ['invalid JSON', JSON.stringify({ errors: [{ type: 'FORBIDDEN', message: 'x'.repeat(1024 * 1024) }] })]) {
    const response = new Response(body);
    expect(await isReplayableDenial(response, true, true)).toBe(false);
    expect(await response.text()).toBe(body);
  }
});
