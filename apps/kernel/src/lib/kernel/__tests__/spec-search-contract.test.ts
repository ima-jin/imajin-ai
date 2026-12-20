import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const spec = parse(readFileSync(new URL('../../../../api-spec/registry.yaml', import.meta.url), 'utf8'));
const search = spec.paths['/spec/search'].get;

describe('published spec-search contract', () => {
  it('publishes public GET on the node root, not the registry prefix', () => {
    expect(search.servers).toEqual([{ url: '/' }]);
    expect(search.security).toEqual([]);
    expect(search.operationId).toBe('spec_search');
  });

  it('documents the exact trimmed query bounds and optional reach selector', () => {
    expect(search.parameters).toEqual([
      expect.objectContaining({
        name: 'q', in: 'query', required: true,
        schema: { type: 'string', minLength: 1, maxLength: 200 },
      }),
      expect.objectContaining({
        name: 'reach', in: 'query', required: false,
        schema: { type: 'string', minLength: 1, maxLength: 256 },
      }),
    ]);
    expect(search.description).toContain('three recipient-bound operations');
    expect(search.description).toContain('Missing or disabled reach never falls back');
  });

  it('pins the response envelope, matching fields and optional x-ui extension', () => {
    const result = search.responses['200'].content['application/json'].schema;
    expect(result.required).toEqual(['query', 'count', 'results', 'unavailableServices']);
    const hit = result.properties.results.items;
    expect(hit.required).toEqual(['service', 'endpoint', 'method', 'path', 'summary', 'matchingFields']);
    expect(hit.properties.summary.type).toEqual(['string', 'null']);
    expect(hit.properties.matchingFields.items.required).toEqual(['field', 'value']);
    expect(hit.properties).toHaveProperty('x-ui');
    expect(Object.keys(search.responses)).toEqual(['200', '400', '404', '503']);
  });
});
