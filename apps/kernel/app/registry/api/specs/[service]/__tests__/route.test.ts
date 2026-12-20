import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '../route';

afterEach(() => vi.unstubAllGlobals());

describe('standalone service spec proxy', () => {
  it.each([
    ['corpus', 'http://localhost:8013/spec'],
    ['events', 'http://localhost:3006/events/api/spec'],
  ])('serves %s from its canonical spec path as JSON', async (service, upstream) => {
    const fetcher = vi.fn().mockResolvedValue(new Response(
      'openapi: 3.1.0\npaths: {}',
      { headers: { 'content-type': 'text/yaml' } },
    ));
    vi.stubGlobal('fetch', fetcher);
    const response = await GET(new NextRequest(`https://node.example/registry/api/specs/${service}`), {
      params: Promise.resolve({ service }),
    });
    expect(response.status).toBe(200);
    expect(fetcher).toHaveBeenCalledWith(upstream, { next: { revalidate: 60 } });
    expect(await response.json()).toEqual({ openapi: '3.1.0', paths: {} });
  });
});
