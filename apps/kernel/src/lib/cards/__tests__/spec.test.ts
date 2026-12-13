import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { cardRegistry } from '../index';
import { GET } from '../../../../app/spec/route';
import { GET as apiGET } from '../../../../app/api/spec/route';

afterEach(() => vi.restoreAllMocks());

describe('kernel card discovery', () => {
  it.each([['/spec', GET], ['/api/spec', apiGET]])('%s exposes registry intent metadata without reading state', async (_path, get) => {
    vi.spyOn(process, 'cwd').mockReturnValue(fileURLToPath(new URL('../../../../', import.meta.url)));
    const resolve = vi.spyOn(cardRegistry, 'resolve');
    const response = get();
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/yaml');
    const spec = parse(await response.text());
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths['/api/alpha'].post).toBeDefined();
    expect(spec.paths['/warp/api/environments'].get).toBeDefined();
    expect(spec.components).toBeDefined();
    expect(spec['x-imajin-cards']).toMatchObject({
      version: 1,
      state: expect.stringContaining('never supplied by a placement or stored as step state'),
      actions: expect.stringContaining('human session'),
      kinds: cardRegistry.describe(),
    });
    expect(spec['x-imajin-cards'].kinds).toContainEqual(expect.objectContaining({
      kind: 'profile-name', intents: ['set up my profile name'], objectId: expect.any(String),
    }));
    expect(resolve).not.toHaveBeenCalled();
    expect(spec['x-imajin-cards'].kinds).toContainEqual(expect.objectContaining({ kind: 'staff-jin-box' }));
    expect(JSON.stringify(spec['x-imajin-cards'])).not.toContain('displayName');
  });
});
