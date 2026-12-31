import { vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { validateConfig } from '../../../deploy/hetzner-runner/config.mjs';
import { controller } from '../../../deploy/hetzner-runner/lifecycle.mjs';

export const rawConfig = () => ({
  ownerDid: 'did:imajin:business', authServiceUrl: 'https://jin.example/auth',
  bootstrapPath: '/etc/imajin/ci-identity.json', statePath: '/var/lib/imajin-hetzner-runner/events.jsonl',
  appId: 100, installationId: 200, maxHourlyEur: 0.5,
});
export const archive = () => ({
  url: 'https://github.com/actions/runner/releases/download/v2.330.0/actions-runner-linux-x64-2.330.0.tar.gz',
  sha256: randomBytes(32).toString('hex'),
});
export const ack = () => ({ used: vi.fn(), failed: vi.fn(), discarded: vi.fn() });
export function fixture() {
  const config = validateConfig(rawConfig());
  const events = [];
  let time = Date.parse('2026-12-30T00:00:00Z');
  const servers = [];
  const runners = [];
  const audit = { append: vi.fn(async event => { events.push(event); }), read: vi.fn(async () => [...events]) };
  const cloud = {
    list: vi.fn(async () => [...servers]), price: vi.fn(async () => 0.2),
    create: vi.fn(async body => {
      const server = { id: servers.length + 1, name: body.name, labels: body.labels, created: new Date(time).toISOString(), status: 'running' };
      servers.push(server);
      return server;
    }),
    remove: vi.fn(async id => { const index = servers.findIndex(server => server.id === id); if (index >= 0) servers.splice(index, 1); }),
  };
  const github = {
    list: vi.fn(async () => [...runners]),
    jit: vi.fn(async name => {
      const runner = { id: runners.length + 100, name, busy: false, status: 'online', labels: [{ name: config.label }] };
      runners.push(runner);
      return { id: runner.id, value: randomBytes(32).toString('base64') };
    }),
    remove: vi.fn(async id => { const index = runners.findIndex(runner => runner.id === id); if (index >= 0) runners.splice(index, 1); }),
  };
  const delivery = { assertReady: vi.fn(), archive: vi.fn(async () => archive()), grant: vi.fn(),
    prepare: vi.fn(), reconcile: vi.fn() };
  const instance = controller(config, { cloud, github, audit, delivery, now: () => time });
  return { config, events, servers, runners, audit, cloud, github, delivery, instance,
    advance: seconds => { time += seconds * 1000; }, now: () => time };
}
