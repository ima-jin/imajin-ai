import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createGitHub, createHetzner, jsonClient } from '../../deploy/hetzner-runner/api.mjs';
import { consumeJit, executeJit } from '../../deploy/hetzner-runner/consumer.mjs';
import { validateConfig } from '../../deploy/hetzner-runner/config.mjs';
import { loadControllerCredentials, runController } from '../../deploy/hetzner-runner/runtime.mjs';
import { ack, rawConfig } from './fixtures/hetzner-runner.mjs';

const response = (value, status = 200) => new Response(status === 204 ? null : JSON.stringify(value), { status });
const opaque = () => randomBytes(32).toString('base64');
let appKey;
beforeAll(() => { appKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }); });
afterEach(() => vi.useRealTimers());

describe('GitHub App JIT only', () => {
  function setup() {
    const config = validateConfig(rawConfig());
    const handle = ack();
    const token = opaque();
    const transport = vi.fn(async (url) => url.includes('/access_tokens')
      ? response({ token, expires_at: new Date(Date.now() + 3600000).toISOString() })
      : response({ runner: { id: 100 }, encoded_jit_config: opaque() }));
    return { config, handle, transport, github: createGitHub(config, appKey, handle, transport) };
  }
  it('requests a repo-restricted installation token and JIT with the required label', async () => {
    const f = setup();
    const jit = await f.github.jit('runner');
    expect(jit.id).toBe(100);
    const requests = f.transport.mock.calls;
    expect(JSON.parse(requests[0][1].body)).toEqual({ repositories: ['imajin-ai'], permissions: { administration: 'write' } });
    expect(requests[1][0]).toBe('https://api.github.com/repos/ima-jin/imajin-ai/actions/runners/generate-jitconfig');
    expect(JSON.parse(requests[1][1].body).labels).toContain('imajin-self-hosted');
    expect(JSON.parse(requests[1][1].body).labels).toContain(f.config.label);
    expect(JSON.parse(requests[1][1].body).work_folder).toBe('/srv/ci/work');
    expect(f.handle.used).toHaveBeenCalledOnce();
    expect(f.handle.used).toHaveBeenCalledWith('installation-token-created');
    expect(f.handle.failed).not.toHaveBeenCalled();
    await f.github.jit('runner-two');
    expect(f.transport.mock.calls.filter(([url]) => url.includes('/access_tokens'))).toHaveLength(1);
  });
  it('does not fall back to a PAT on invalid or denied App credentials', async () => {
    const f = setup();
    const bad = createGitHub(f.config, opaque(), f.handle, f.transport);
    await expect(bad.jit('runner')).rejects.toThrow('provider request unavailable');
    expect(f.transport).not.toHaveBeenCalled();
    expect(f.handle.failed).toHaveBeenCalledWith('invalid-app-key');
    f.transport.mockResolvedValue(response({}, 403));
    await expect(f.github.jit('runner')).rejects.toThrow();
    expect(f.handle.failed).toHaveBeenCalledWith('app-token-refused');
  });
  it('rejects malformed installation and JIT responses', async () => {
    const f = setup();
    f.transport.mockResolvedValueOnce(response({}));
    await expect(f.github.jit('runner')).rejects.toThrow();
    const g = setup();
    g.transport.mockImplementation(async url => url.includes('/access_tokens')
      ? response({ token: opaque(), expires_at: new Date(Date.now() + 3600000).toISOString() }) : response({ runner: { id: 0 } }));
    await expect(g.github.jit('runner')).rejects.toThrow('Invalid JIT');
  });
  it('paginates registrations and handles an already-deregistered runner', async () => {
    const f = setup();
    f.transport.mockImplementation(async url => {
      if (url.includes('/access_tokens')) return response({ token: opaque(), expires_at: new Date(Date.now() + 3600000).toISOString() });
      if (new URL(url).searchParams.get('page') === '1') return response({ runners: Array.from({ length: 100 }, (_, id) => ({ id })) });
      if (new URL(url).searchParams.get('page') === '2') return response({ runners: [{ id: 100 }] });
      return response({}, 404);
    });
    expect(await f.github.list()).toHaveLength(101);
    await expect(f.github.remove(100)).resolves.toBeNull();
  });
});

describe('Hetzner provider', () => {
  function setup(change = {}) {
    const config = validateConfig(rawConfig());
    const pricing = { currency: 'EUR',
      server_types: [{ id: 1, prices: [{ location: 'fsn1', price_hourly: { gross: '0.2' } }] }],
      primary_ips: [{ type: 'ipv4', prices: [{ location: 'fsn1', price_hourly: { gross: '0.001' } }] }], ...change };
    const transport = vi.fn(async url => response(url.endsWith('/pricing') ? { pricing }
      : { server_types: [{ id: 1, name: config.serverType, architecture: 'x86' }] }));
    return { config, transport, cloud: createHetzner(opaque(), transport) };
  }
  it('includes IPv4 in a current gross EUR price and enforces the ceiling', async () => {
    const f = setup();
    expect(await f.cloud.price(f.config)).toBeCloseTo(0.201);
    await expect(f.cloud.price({ ...f.config, maxHourlyEur: 0.1 })).rejects.toThrow('ceiling');
  });
  it.each([{ currency: 'USD' }, { primary_ips: [] }, { server_types: [] }])('rejects missing or incompatible price %j', async change => {
    const f = setup(change); await expect(f.cloud.price(f.config)).rejects.toThrow();
  });
  it('rejects non-x86 types', async () => {
    const f = setup();
    f.transport.mockImplementation(async () => response({ server_types: [{ name: f.config.serverType, architecture: 'arm' }] }));
    await expect(f.cloud.price(f.config)).rejects.toThrow('x86');
  });
  it('never equates accepted DELETE with actual VM deletion', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.transport.mockResolvedValueOnce(response({ action: { status: 'running' } }))
      .mockResolvedValueOnce(response({ server: { id: 1 } }))
      .mockResolvedValueOnce(response({}, 404));
    const removing = f.cloud.remove(1);
    await vi.runAllTimersAsync();
    await removing;
    expect(f.transport).toHaveBeenCalledTimes(3);
  });
  it('confirms already absent VMs and validates server-create results', async () => {
    const f = setup(); f.transport.mockResolvedValue(response({}, 404));
    await f.cloud.remove(1);
    f.transport.mockResolvedValue(response({}));
    await expect(f.cloud.create({})).rejects.toThrow('Invalid server');
    f.transport.mockResolvedValue(response({ server: { id: 42 } }));
    expect((await f.cloud.create({})).id).toBe(42);
  });
  it('filters server queries by owner and fails closed on invalid lists', async () => {
    const f = setup(); f.transport.mockResolvedValueOnce(response({ servers: [] }));
    expect(await f.cloud.list(f.config.owner)).toEqual([]);
    expect(decodeURIComponent(f.transport.mock.calls[0][0])).toContain(`label_selector=imajin-ci=ephemeral,owner=${f.config.owner}`);
    await expect(f.cloud.list(f.config.owner)).rejects.toThrow('Invalid provider list');
  });
  it.each([401, 403, 429, 500])('redacts refused responses (%s)', async status => {
    const value = opaque();
    const transport = vi.fn(async () => response({ error: value }, status));
    const request = jsonClient('https://api.hetzner.cloud/v1', async () => value, transport);
    await expect(request('GET', '/servers')).rejects.toThrow('Runner provider request unavailable');
    const options = transport.mock.calls[0][1];
    expect(options.redirect).toBe('error');
    expect(options.signal).toBeDefined();
  });
  it('redacts thrown transport diagnostics', async () => {
    const request = jsonClient('https://api.github.com', async () => opaque(), async () => { throw new Error(opaque()); });
    await expect(request('GET', '/')).rejects.toThrow('Runner provider request unavailable');
  });
});

describe('vault fetch and deferred ack', () => {
  const identity = () => ({ did: 'did:imajin:box', privateKey: randomBytes(32).toString('hex') });
  function consumer() {
    const handle = ack();
    const credentials = { values: { JIT_CONFIG: opaque() }, acks: { JIT_CONFIG: handle } };
    return { handle, credentials, params: { identity: identity(), grantId: 'vdg_test', authServiceUrl: 'https://jin.example/auth' },
      load: vi.fn(async () => credentials) };
  }
  it('fetches as the box and sends ONE ack after a job, not at fetch', async () => {
    const f = consumer();
    const execute = vi.fn(async () => { expect(f.handle.used).not.toHaveBeenCalled(); });
    await consumeJit(f.params, f.load, execute);
    expect(f.load).toHaveBeenCalledWith(expect.objectContaining({ identity: f.params.identity, grant: 'vdg_test', purpose: 'ci.hetzner.jit' }));
    expect(f.handle.used).toHaveBeenCalledOnce();
    expect(f.handle.failed).not.toHaveBeenCalled();
    expect(f.credentials.values).toEqual({});
  });
  it('reports failed rather than used if the listener fails', async () => {
    const f = consumer();
    await expect(consumeJit(f.params, f.load, async () => { throw new Error(opaque()); })).rejects.toThrow('JIT listener unavailable');
    expect(f.handle.failed).toHaveBeenCalledOnce(); expect(f.handle.used).not.toHaveBeenCalled();
    expect(f.credentials.values).toEqual({});
  });
  it.each(['wrong-recipient', 'revoked', 'expired', 'unclaimed', 'vault-unavailable'])('fails closed on vault %s', async () => {
    const f = consumer(); f.load.mockRejectedValue(new Error('Vault refused'));
    const execute = vi.fn();
    await expect(consumeJit(f.params, f.load, execute)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled(); expect(f.handle.used).not.toHaveBeenCalled();
  });
  it.each([{ identity: null }, { grantId: '../foreign' }, { authServiceUrl: 'http://jin.example/auth' },
    { authServiceUrl: 'https://user@jin.example/auth' }, { authServiceUrl: 'https://jin.example/auth?x=1' }])('rejects missing identity and unsafe selectors %j', async change => {
    const f = consumer();
    await expect(consumeJit({ ...f.params, ...change }, f.load)).rejects.toThrow();
    expect(f.load).not.toHaveBeenCalled();
  });
  it('does not launch on missing JIT values', async () => {
    const f = consumer(); f.credentials.values = {};
    const execute = vi.fn();
    await expect(consumeJit(f.params, f.load, execute)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled(); expect(f.handle.failed).toHaveBeenCalledOnce();
  });
  it('uses no shell, secret argv, inherited credentials or forwarded output', async () => {
    const child = new EventEmitter();
    const launch = vi.fn(() => child);
    const value = opaque();
    const pending = executeJit(value, launch);
    const [path, args, options] = launch.mock.calls[0];
    expect(path).toBe('/run/imajin-ci/runner/bin/Runner.Listener');
    expect(args).toEqual(['run']);
    expect(options.env).toEqual({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/run/imajin-ci/runner', ACTIONS_RUNNER_INPUT_JITCONFIG: value });
    expect(options.stdio).toBe('ignore');
    child.emit('exit', 0); await pending;
  });
  it.each(['error', 'exit'])('redacts listener %s', async event => {
    const child = new EventEmitter();
    const pending = executeJit(opaque(), () => child);
    child.emit(event, event === 'exit' ? 1 : new Error(opaque()));
    await expect(pending).rejects.toThrow('JIT listener unavailable');
  });
  it('loads cloud and App credentials from purpose-scoped vault grants', async () => {
    const credentials = { values: { HETZNER_TOKEN: opaque(), GITHUB_APP_KEY: opaque() }, acks: { HETZNER_TOKEN: ack(), GITHUB_APP_KEY: ack() } };
    const load = vi.fn(async () => credentials);
    await loadControllerCredentials(validateConfig(rawConfig()), identity(), load);
    expect(load.mock.calls[0][0].keys).toEqual([
      { key: 'HETZNER_TOKEN', resolveGrantByPurpose: validateConfig(rawConfig()).vaultPurposes.cloud, onMissing: 'fail' },
      { key: 'GITHUB_APP_KEY', resolveGrantByPurpose: validateConfig(rawConfig()).vaultPurposes.app, onMissing: 'fail' },
    ]);
    expect(credentials.acks.HETZNER_TOKEN.used).not.toHaveBeenCalled();
    expect(credentials.acks.GITHUB_APP_KEY.used).not.toHaveBeenCalled();
  });
  it('rejects incomplete controller grants and missing operator identity', async () => {
    const handle = ack();
    await expect(loadControllerCredentials(validateConfig(rawConfig()), identity(), async () => ({ values: {}, acks: { HETZNER_TOKEN: handle } }))).rejects.toThrow();
    expect(handle.discarded).toHaveBeenCalledOnce();
    const read = vi.fn(async () => { throw new Error('Operator unavailable'); });
    await expect(runController(validateConfig(rawConfig()), { action: 'up', count: 1 }, { read })).rejects.toThrow('Operator unavailable');
  });
  it('runs real status orchestration through mock providers, then releases all credential references', async () => {
    const credentials = { values: { HETZNER_TOKEN: opaque(), GITHUB_APP_KEY: appKey }, acks: { HETZNER_TOKEN: ack(), GITHUB_APP_KEY: ack() } };
    const journal = { append: vi.fn(), read: vi.fn(async () => []), close: vi.fn() };
    const transport = vi.fn(async url => {
      if (url.startsWith('https://api.hetzner.cloud/')) return response({ servers: [] });
      if (url.endsWith('/access_tokens')) return response({ token: opaque(), expires_at: new Date(Date.now() + 3600000).toISOString() });
      return response({ runners: [] });
    });
    const status = await runController(validateConfig(rawConfig()), { action: 'status', count: 1 }, {
      read: async () => identity(), load: async () => credentials, journal: async () => journal, transport,
      makeDelivery: async () => ({}),
    });
    expect(status).toMatchObject({ enabled: true, servers: [], orphanRunners: [] });
    expect(credentials.values).toEqual({});
    expect(credentials.acks.HETZNER_TOKEN.used).toHaveBeenCalledOnce();
    expect(credentials.acks.GITHUB_APP_KEY.used).toHaveBeenCalledOnce();
    expect(journal.close).toHaveBeenCalledOnce();
  });
  it.each(['up', 'down', 'status', 'reap'])('refuses %s before provider calls when business authorization is lost', async action => {
    const credentials = { values: { HETZNER_TOKEN: opaque(), GITHUB_APP_KEY: appKey }, acks: { HETZNER_TOKEN: ack(), GITHUB_APP_KEY: ack() } };
    const transport = vi.fn();
    await expect(runController(validateConfig(rawConfig()), { action, count: 1 }, {
      read: async () => identity(), load: async () => credentials,
      journal: async () => ({ close: vi.fn() }), transport,
      makeDelivery: async () => ({ authorize: async () => { throw new Error('Business authority refused'); } }),
    })).rejects.toThrow('Business authority refused');
    expect(transport).not.toHaveBeenCalled();
  });
  it('acks a refused cloud credential as failed without exposing diagnostics', async () => {
    const credentials = { values: { HETZNER_TOKEN: opaque(), GITHUB_APP_KEY: appKey }, acks: { HETZNER_TOKEN: ack(), GITHUB_APP_KEY: ack() } };
    await expect(runController(validateConfig(rawConfig()), { action: 'status', count: 1 }, {
      read: async () => identity(), load: async () => credentials,
      journal: async () => ({ close: vi.fn() }), makeDelivery: async () => ({}),
      transport: async () => response({}, 403),
    })).rejects.toThrow('Runner provider request unavailable');
    expect(credentials.acks.HETZNER_TOKEN.failed).toHaveBeenCalledOnce();
    expect(credentials.acks.HETZNER_TOKEN.used).not.toHaveBeenCalled();
  });
  it('discards unused controller credentials when opening its journal fails', async () => {
    const credentials = { values: { HETZNER_TOKEN: opaque(), GITHUB_APP_KEY: appKey }, acks: { HETZNER_TOKEN: ack(), GITHUB_APP_KEY: ack() } };
    await expect(runController(validateConfig(rawConfig()), { action: 'status', count: 1 }, {
      read: async () => identity(), load: async () => credentials, journal: async () => { throw new Error('unavailable'); },
    })).rejects.toThrow('unavailable');
    expect(credentials.acks.HETZNER_TOKEN.discarded).toHaveBeenCalledOnce();
    expect(credentials.acks.HETZNER_TOKEN.used).not.toHaveBeenCalled();
    expect(credentials.values).toEqual({});
  });
});
