import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import SwaggerParser from '@apidevtools/swagger-parser';
import { classifySpec } from '../../cloudflare/classification-source';
import { GET as rootSpec } from '../../../../app/spec/route';
import { GET as apiSpec } from '../../../../app/api/spec/route';
import { GET as warpSpec } from '../../../../app/warp/api/spec/route';

const kernel = fileURLToPath(new URL('../../../../', import.meta.url));
const spec = parse(readFileSync(new URL('../../../../api-spec/warp.yaml', import.meta.url), 'utf8'));
const paths = ['/warp/api/environments', '/warp/api/environments/{id}'];
afterEach(() => vi.restoreAllMocks());

describe('environment discovery specifications', () => {
  it('is a valid OpenAPI document, including host paths and response descriptions', async () => {
    await expect(SwaggerParser.validate(structuredClone(spec))).resolves.toBeDefined();
  });
  it.each(paths)('documents %s as a scoped read with acting identity and negative responses', path => {
    expect(Object.keys(spec.paths[path])).toEqual(['get']);
    const op = spec.paths[path].get;
    expect(op['x-required-scope']).toBe('warp:dispatch');
    expect(op.security).toEqual(spec.security);
    expect(op.parameters).toEqual(expect.arrayContaining([
      { $ref: '#/components/parameters/ActingFor' }, { $ref: '#/components/parameters/ActingAs' },
    ]));
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['200', '401', '403', '409', 'default']));
    expect(spec.security).toEqual([{ bearerAuth: [] }, { sessionCookie: [] }]);
  });

  it('classifies both routes explicitly and conservatively', () => {
    const classified = classifySpec(spec, 'api-spec/warp.yaml');
    expect(classified.filter(entry => paths.includes(entry.path))).toHaveLength(2);
    for (const path of paths) {
      expect(classified).toContainEqual(expect.objectContaining({ path, method: 'GET', class: 'proxy-unsafe' }));
      expect(spec.paths[path].get['x-edge-reason']).toContain('Never cache');
    }
  });

  it.each([rootSpec, apiSpec, warpSpec])('serves both paths from root and service specs', async handler => {
    vi.spyOn(process, 'cwd').mockReturnValue(kernel);
    const response = handler();
    expect(response.headers.get('content-type')).toContain('yaml');
    const document = parse(await response.text());
    for (const path of paths) expect(document.paths[path]).toEqual(spec.paths[path]);
    if (handler === warpSpec) {
      expect(document.components).toEqual(spec.components);
    } else {
      // The aggregate spec retains every Warp definition and also describes other connectors.
      expect(document.components).toMatchObject(spec.components);
      expect(document.components.schemas.TailnetInventory).toBeDefined();
    }
  });
  it.each([rootSpec, apiSpec, warpSpec])('serves host dispatch, registration and run schemas', async handler => {
    vi.spyOn(process, 'cwd').mockReturnValue(kernel);
    const document = parse(await handler().text());
    const dispatch = document.paths['/warp/api/dispatch'].post;
    expect(dispatch.requestBody.content['application/json'].schema.properties.host)
      .toEqual({ $ref: '#/components/schemas/WorkerHost' });
    expect(document.components.schemas.WorkerHost.pattern).toBe('^(?!warp)[A-Za-z0-9_.-]+$');
    for (const path of ['/warp/api/runs', '/warp/api/runs/{runId}', '/warp/api/hosts']) {
      expect(document.paths[path]).toEqual(spec.paths[path]);
    }
    expect(document.components.schemas.Run.required).toContain('host');
  });
});
