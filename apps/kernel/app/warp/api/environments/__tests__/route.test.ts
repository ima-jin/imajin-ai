import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ session: vi.fn(), app: vi.fn(), key: vi.fn(), fetch: vi.fn() }));
vi.mock('@imajin/auth', () => ({
  requireAuth: h.session,
  requireAppAuth: h.app,
  resolveActingDid: (identity: { id: string; actingFor?: string }) => identity.actingFor ?? identity.id,
}));
vi.mock('@/src/lib/warp/connector', () => ({ requireAgentKey: h.key }));
vi.mock('@/src/lib/kernel/cors', () => ({
  corsHeaders: () => ({ 'Access-Control-Allow-Origin': 'https://app.imajin.ai' }),
  corsOptions: () => new Response(null, { status: 204 }),
}));

import * as list from '../route';
import * as detail from '../[id]/route';

const HUMAN = 'did:imajin:member';
const ORG = 'did:imajin:org';
const AGENT = 'did:imajin:agent';
let credential: string;
let privateValue: string;
const config = () => ({
  name: 'Development',
  docker_image: 'node:22-bookworm',
  github_repos: [{ owner: 'ima-jin', repo: 'imajin-ai' }],
  setup_commands: ['pnpm install --frozen-lockfile'],
  description: 'Shared development',
  providers: { aws: { role_arn: 'arn:aws:iam::123456789012:role/dev' } },
  secrets: [{ name: 'DEPLOY_TOKEN', value: privateValue }],
  env_vars: { DATABASE_URL: privateValue },
});
const record = () => ({ uid: 'env-1', config: config(), last_updated: '2026-12-02T00:00:00Z' });

const request = (headers: Record<string, string> = {}) =>
  new NextRequest('https://kernel.test/warp/api/environments', { headers });

const routes = [
  { name: 'list', module: list, invoke: (req = request()) => list.GET(req), payload: () => ({ environments: [record(), { uid: 'env-2', config: {} }] }), path: '/agent/environments' },
  { name: 'detail', module: detail, invoke: (req = request(), id = 'env-1') => detail.GET(req, { params: Promise.resolve({ id }) }), payload: record, path: '/agent/environments/env-1' },
];

beforeEach(() => {
  vi.resetAllMocks();
  credential = randomUUID();
  privateValue = randomUUID();
  h.key.mockResolvedValue(credential);
  h.session.mockResolvedValue({ identity: { id: HUMAN, subtype: 'human' } });
  vi.stubGlobal('fetch', h.fetch);
  vi.stubEnv('WARP_API_BASE_URL', 'https://warp.test/api/v1/');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each(routes)('$name environment read', route => {
  beforeEach(() => { h.fetch.mockImplementation(async () => Response.json(route.payload())); });

  it('reads as the personal principal using only its sealed key, with no cache or redirect following', async () => {
    const response = await route.invoke();
    expect(response.status).toBe(200);
    expect(h.key).toHaveBeenCalledOnce();
    expect(h.key).toHaveBeenCalledWith(HUMAN);
    const [url, init] = h.fetch.mock.calls[0];
    expect(String(url)).toBe(`https://warp.test/api/v1${route.path}`);
    expect(init).toMatchObject({
      method: 'GET', headers: { Authorization: `Bearer ${credential}`, Accept: 'application/json' },
      redirect: 'manual', cache: 'no-store',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.imajin.ai');
    expect(route.module.OPTIONS(request()).status).toBe(204);
    expect(Object.keys(route.module).sort()).toEqual(['GET', 'OPTIONS', 'dynamic']);
  });

  it('returns every environment, full config and stable aliases without secret values', async () => {
    const response = await route.invoke();
    const text = await response.text();
    expect(text).not.toContain(privateValue);
    expect(text).not.toContain(credential);
    const body = JSON.parse(text);
    const result = route.name === 'list' ? body.environments[0] : body;
    expect(result).toEqual({
      ...record(),
      id: 'env-1', name: config().name, image: config().docker_image,
      repos: config().github_repos, setupCommands: config().setup_commands,
      config: { ...config(), secrets: ['DEPLOY_TOKEN'], env_vars: ['DATABASE_URL'] },
    });
    if (route.name === 'list') {
      expect(body.environments).toHaveLength(2);
      expect(body.environments[1]).toMatchObject({ id: 'env-2', name: null, image: null, repos: [], setupCommands: [] });
    }
  });

  it('retains the member actor while selecting the acting organization credential', async () => {
    h.session.mockResolvedValue({ identity: { id: HUMAN, actingAs: ORG } });
    expect((await route.invoke()).status).toBe(200);
    expect(h.key).toHaveBeenCalledWith(ORG, { actorDid: HUMAN, actingAs: ORG });
    expect(h.session).toHaveBeenCalledWith(expect.anything(), { service: 'warp', allowMemberActAs: true });
  });

  it('honors verified X-Acting-For instead of the agent identity', async () => {
    h.app.mockResolvedValue({ appAuth: { userDid: AGENT, actingFor: HUMAN } });
    const req = request({ authorization: 'Bearer app-fixture', 'X-Acting-For': HUMAN });
    expect((await route.invoke(req)).status).toBe(200);
    expect(h.app).toHaveBeenCalledWith(req, { scope: 'warp:dispatch', service: 'warp', allowMemberActAs: true });
    expect(h.key).toHaveBeenCalledWith(HUMAN, { actorDid: AGENT, actingFor: HUMAN });
    expect(h.session).not.toHaveBeenCalled();
  });

  it('does not trust an unverified acting selector', async () => {
    await route.invoke(request({ 'X-Acting-For': ORG, 'x-acting-as': ORG }));
    expect(h.key).toHaveBeenCalledWith(HUMAN);
  });

  it.each([401, 403])('stops before credentials and egress when shared auth denies with %s', async status => {
    h.session.mockResolvedValue({ error: 'Denied', status });
    expect((await route.invoke()).status).toBe(status);
    expect(h.key).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('does not fall back to a session when an app grant is denied', async () => {
    h.app.mockResolvedValue({ error: 'Missing scope', status: 403 });
    expect((await route.invoke(request({ authorization: 'Bearer app-fixture' }))).status).toBe(403);
    expect(h.session).not.toHaveBeenCalled();
    expect(h.key).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it.each([{ userDid: '' }, { userDid: AGENT, isServiceToken: true }])('denies actorless app-service context %j', async appAuth => {
    h.app.mockResolvedValue({ appAuth });
    expect((await route.invoke(request({ authorization: 'Bearer app-fixture' }))).status).toBe(403);
    expect(h.key).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['warp_no_grant', 403], ['warp_no_secret', 409],
  ])('returns %s without an upstream call', async (error, status) => {
    h.key.mockRejectedValue(new Error(`${error}: fixture`));
    const response = await route.invoke();
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 405, 429, 500, 501, 503])('preserves upstream %s and the complete error, never an empty list', async status => {
    const problem = { error: 'Environment unavailable', status, title: 'Upstream refusal', detail: 'No access', type: 'https://warp.test/errors/unavailable', retryable: false, trace_id: 'trace-1', extension: { retained: true } };
    h.fetch.mockResolvedValue(Response.json(problem, { status }));
    const response = await route.invoke();
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(problem);
    expect(h.fetch).toHaveBeenCalledOnce();
  });

  it('preserves non-JSON upstream errors', async () => {
    h.fetch.mockResolvedValue(new Response('Unsupported environment resource', { status: 501, headers: { 'content-type': 'text/plain' } }));
    const response = await route.invoke();
    expect(response.status).toBe(501);
    expect(await response.text()).toBe('Unsupported environment resource');
  });

  it('preserves the exact unredacted JSON error text and a bodyless upstream response', async () => {
    const problem = '{ "error": "Access denied", "extension": 1 }\n';
    h.fetch.mockResolvedValueOnce(new Response(problem, { status: 403, headers: { 'content-type': 'application/problem+json' } }));
    const response = await route.invoke();
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(problem);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    h.fetch.mockResolvedValueOnce(new Response(null, { status: 304 }));
    const empty = await route.invoke();
    expect(empty.status).toBe(304);
    expect(await empty.text()).toBe('');
  });

  it('refuses credential echoes even in upstream errors', async () => {
    h.fetch.mockResolvedValue(Response.json({ error: credential, secrets: { TOKEN: privateValue } }, { status: 403 }));
    const response = await route.invoke();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: '[REDACTED]', secrets: ['TOKEN'] });
  });

  it('redacts a credential echo encoded as JSON unicode escapes', async () => {
    const encoded = [...credential].map(character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    h.fetch.mockResolvedValue(new Response(`{"error":"${encoded}"}`, { status: 403 }));
    const response = await route.invoke();
    expect(await response.json()).toEqual({ error: '[REDACTED]' });
  });

  it('maps an interrupted upstream response body to a non-disclosing 502', async () => {
    const response = Response.json(route.payload());
    vi.spyOn(response, 'text').mockRejectedValue(new Error(privateValue));
    h.fetch.mockResolvedValue(response);
    expect((await route.invoke()).status).toBe(502);
  });

  it('redacts nested map, object-list and assignment-list variants to names', async () => {
    const item = record();
    Object.assign(item.config, { nested: {
      env: [`A=${privateValue}`, 'NAME_ONLY', { key: 'B', value: privateValue }, {}, null],
      environmentVariables: [{ name: 'C', value: privateValue }],
      environment_vars: null,
      envVars: privateValue,
      secrets: ['NAMED_SECRET'],
    } });
    h.fetch.mockResolvedValue(Response.json(route.name === 'list' ? { environments: [item] } : item));
    const body = await (await route.invoke()).json();
    expect((route.name === 'list' ? body.environments[0] : body).config.nested).toEqual({
      env: ['A', 'NAME_ONLY', 'B'], environmentVariables: ['C'], environment_vars: [], envVars: [], secrets: ['NAMED_SECRET'],
    });
  });

  it.each([null, {}, [], { environments: null }, { environments: [{}] }])('fails explicitly on malformed successful payload %j', async body => {
    h.fetch.mockResolvedValue(Response.json(body));
    const response = await route.invoke();
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: 'warp_upstream_error' });
  });

  it('fails explicitly on a non-JSON success', async () => {
    h.fetch.mockResolvedValue(new Response('not JSON'));
    expect((await route.invoke()).status).toBe(502);
  });

  it('does not expose unexpected transport exception text', async () => {
    h.fetch.mockRejectedValue(new Error(privateValue));
    const response = await route.invoke();
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(privateValue);
  });
});

it.each(['', ' ', '.', '..'])('refuses invalid environment id %j before credential access', async id => {
  const response = await detail.GET(request(), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(400);
  expect(h.key).not.toHaveBeenCalled();
  expect(h.fetch).not.toHaveBeenCalled();
});

it('encodes the environment id as one path segment', async () => {
  h.fetch.mockResolvedValue(Response.json(record()));
  await detail.GET(request(), { params: Promise.resolve({ id: ' ../other?query#fragment ' }) });
  expect(String(h.fetch.mock.calls[0][0])).toBe('https://warp.test/api/v1/agent/environments/..%2Fother%3Fquery%23fragment');
});

it('uses the configured default platform origin only when no override is provided', async () => {
  vi.stubEnv('WARP_API_BASE_URL', '');
  h.fetch.mockResolvedValue(Response.json({ environments: [] }));
  expect(await (await list.GET(request())).json()).toEqual({ environments: [] });
  expect(String(h.fetch.mock.calls[0][0])).toBe('https://app.warp.dev/api/v1/agent/environments');
});
