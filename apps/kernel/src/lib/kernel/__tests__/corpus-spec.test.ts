import { afterEach, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { ATTESTATION_TYPES, MECHANICAL_ATTESTATION_TYPES } from '@imajin/auth';
import { listApiSpecs } from '../api-specs';
import { GET } from '@/app/auth/api/spec/route';
import { corpusTools } from '../../mcp/tools/corpus';

afterEach(() => vi.restoreAllMocks());
it('discovers every corpus route and MCP tool through the served auth spec', async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(resolve('apps/kernel'));
  const text = await (await GET()).text();
  const spec = parse(text);
  const routes = ['/api/corpus/search', '/api/corpus/load', '/api/corpus/sync', '/api/corpus/status', '/api/corpus/sources', '/api/corpus/source'];
  const discovered = listApiSpecs().find(item => item.service === 'auth')!;
  for (const path of routes) {
    expect(discovered.paths).toContain(path);
    for (const operation of Object.values(spec.paths[path]) as { security: unknown; responses: object }[]) {
      expect(operation.security).toEqual([{ cookieAuth: [] }, { bearerAuth: [] }]);
      expect(operation.responses).toHaveProperty('403');
    }
  }
  for (const tool of corpusTools) expect(text).toContain(tool.name);
  expect(spec.paths['/api/corpus/search'].post.description).toContain('never empty search results');
  expect(spec.paths['/api/corpus/source'].delete.description).toContain('without deleting rows');
  const membership = spec.components.schemas.CorpusTarget.description;
  for (const rule of ['identity_members', 'owners/admins', 'No per-member grant', 'next request', 'never cached', 'audience', 'allowedServices']) {
    expect(membership).toContain(rule);
  }
  expect(spec.paths['/api/corpus/search'].post.description).toContain('Record projection atomically');
  expect(ATTESTATION_TYPES).toContain('corpus.access');
  expect(MECHANICAL_ATTESTATION_TYPES).toContain('corpus.access');
});
