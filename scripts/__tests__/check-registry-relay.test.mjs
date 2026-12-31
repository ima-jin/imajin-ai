import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const script = join(root, 'scripts/check-registry-relay.sh');
const hosts = ['https://registry.imajin.ai', 'https://dev-registry.imajin.ai'];
const directories = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(overrides = {}, args = []) {
  const dir = mkdtempSync(join(tmpdir(), 'registry-relay-'));
  directories.push(dir);
  // Stub curl only: the real Bash checker and Node JSON validator execute.
  writeFileSync(join(dir, 'curl'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.PROBE_LOG, JSON.stringify(args) + '\\n');
const option = name => args[args.indexOf(name) + 1];
const url = args.at(-1);
const parsed = new URL(url);
const method = option('--request');
const legacy = parsed.hostname.startsWith('dev-') ? 'https://dev-jin.imajin.ai' : 'https://jin.imajin.ai';
let response = { status: 404, body: '{}', location: '' };
if (method === 'POST') response.status = 401;
if (parsed.pathname === '/other') response = { status: 301, body: '', location: legacy + '/registry/other' };
if (parsed.pathname.endsWith('/.well-known/dfos-relay')) response = {
  status: 200, body: JSON.stringify({ did: 'did:dfos:fixture', openapi: '/openapi.json', peers: [{ endpoint: 'https://relay.dfos.com' }] }), location: ''
};
if (parsed.pathname.endsWith('/openapi.json')) response = {
  status: 200, body: JSON.stringify({ openapi: '3.1.0', servers: [{ url: parsed.origin }] }), location: ''
};
Object.assign(response, JSON.parse(process.env.PROBE_OVERRIDES)[method + ' ' + url]);
if (response.exit) process.exit(response.exit);
fs.writeFileSync(option('--output'), response.body);
process.stdout.write(String(response.status) + '\\n' + response.location);
`, { mode: 0o755 });
  const result = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`,
      PROBE_LOG: join(dir, 'requests'), PROBE_OVERRIDES: JSON.stringify(overrides),
    },
  });
  const requests = (() => {
    try { return readFileSync(join(dir, 'requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line)); }
    catch { return []; }
  })();
  return { ...result, requests };
}

describe('registry relay host checks (offline curl fixtures, not live evidence)', () => {
  it('checks both hosts and legacy mounts, allowing upstream peers and relative advertisements', () => {
    const result = run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.requests).toHaveLength(16);
    for (const base of hosts) {
      expect(result.stdout).toContain(`POST ${base}/relay/operations -> 401`);
      expect(result.stdout).toContain(`PASS: ${base} direct relay and legacy mount`);
    }
    for (const args of result.requests) {
      expect(args[0]).toBe('-q');
      expect(args).not.toContain('-L');
      expect(args).not.toContain('--location');
      expect(args).toContain('--max-time');
      expect(args).toContain('--connect-timeout');
      expect(args).not.toContain('--user');
      if (args.includes('POST')) {
        expect(args[args.indexOf('--data') + 1]).toBe('{}');
        expect(args).toContain('Content-Type: application/json');
      }
    }
  });

  it('accepts an explicit host with a trailing slash without doubling path separators', () => {
    const result = run({}, [`${hosts[1]}/`]);
    expect(result.status).toBe(0);
    expect(result.requests).toHaveLength(8);
    expect(result.stdout).not.toContain('.ai//');
  });

  it.each(['http://registry.imajin.ai', 'https://example.com', `${hosts[0]}/relay`, `${hosts[0]}?x=1`])(
    'rejects invalid origin %s before any requests', origin => {
      const result = run({}, [origin]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('expected a registry HTTPS origin');
      expect(result.requests).toEqual([]);
    },
  );

  for (const base of hosts) {
    const legacy = base.includes('dev-') ? 'https://dev-jin.imajin.ai' : 'https://jin.imajin.ai';
    it.each([
      ['GET /relay', { status: 301 }],
      ['GET /relay/', { status: 308 }],
      ['GET /relay/operations', { status: 302 }],
      ['GET /relay/operations', { status: 500 }],
      ['GET /relay/operations', { exit: 28 }],
      ['POST /relay/operations', { status: 301 }],
      ['POST /relay/operations', { status: 200 }],
      ['POST /relay/operations', { status: 403 }],
      ['GET /relay/.well-known/dfos-relay', { status: 308 }],
      ['GET /relay/.well-known/dfos-relay', { status: 404 }],
      ['GET /relay/.well-known/dfos-relay', { body: 'not JSON' }],
      ['GET /relay/.well-known/dfos-relay', { body: '{}' }],
      ['GET /relay/.well-known/dfos-relay', { body: '{"openapi":"https://wrong.example/openapi.json"}' }],
      ['GET /relay/.well-known/dfos-relay', { body: '{"openapi":"https://jin.imajin.ai/registry/relay/openapi.json"}' }],
      ['GET /relay/openapi.json', { status: 503 }],
      ['GET /relay/openapi.json', { body: 'not JSON' }],
      ['GET /relay/openapi.json', { body: '{"servers":[{"url":"https://dev-jin.imajin.ai/registry/relay"}]}' }],
      ['GET /relay/openapi.json', { body: '{"servers":[{"url":"https://wrong.example"}]}' }],
      ['GET /relay/openapi.json', { body: '{"servers":[]}' }],
      ['GET /relay/openapi.json', { body: '{"servers":[null]}' }],
      ['GET /relay/openapi.json', { body: '{}' }],
      ['GET /other', { status: 302 }],
      ['GET /other', { location: 'https://wrong.example/registry/other' }],
    ])(`fails closed for ${base}: %s %j`, (request, response) => {
      const [method, path] = request.split(' ');
      const result = run({ [`${method} ${base}${path}`]: response });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL:');
    });
    it.each([301, 308, 503])(`rejects an unavailable legacy mount for ${base}: %s`, status => {
      const result = run({ [`GET ${legacy}/registry/relay`]: { status } });
      expect(result.status).not.toBe(0);
    });
  }
});

describe('registry routing acceptance artifacts', () => {
  it('preserves both supplied live blocks byte-for-byte below the operator header', () => {
    const block = (host, port, destination) => `${host} {
\timport access_log
\t# imajin-ai#3309: serve the DFOS relay directly (no redirect); everything else keeps the redirect
\t@relayslash path /relay/
\thandle @relayslash {
\t\trewrite * /registry/relay?{query}
\t\treverse_proxy localhost:${port}
\t}
\t@relay path /relay /relay/*
\thandle @relay {
\t\trewrite * /registry{uri}
\t\treverse_proxy localhost:${port}
\t}
\thandle {
\t\tredir https://${destination}/registry{uri} permanent
\t}
}
`;
    const config = readFileSync(join(root, 'deploy/caddy/registry.caddy'), 'utf8');
    expect(config.slice(config.indexOf('dev-registry.imajin.ai {'))).toBe(
      block('dev-registry.imajin.ai', 3000, 'dev-jin.imajin.ai') +
      block('registry.imajin.ai', 7000, 'jin.imajin.ai'),
    );
    expect(config).toMatch(/^# Source of truth/);
    expect(config.indexOf('caddy validate')).toBeLessThan(config.indexOf('systemctl reload caddy'));
  });

  it('documents the fragment, shared snippet, operator ordering and unattended checks', () => {
    const docs = readFileSync(join(root, 'docs/ENVIRONMENTS.md'), 'utf8');
    for (const term of ['../deploy/caddy/registry.caddy', 'source of\ntruth', 'not a standalone config',
      '`access_log`', 'caddy validate --config /etc/caddy/Caddyfile', 'systemctl reload caddy',
      'bash scripts/check-registry-relay.sh', 'No signed-in or acting-as identity']) {
      expect(docs).toContain(term);
    }
    expect(docs.indexOf('caddy validate')).toBeLessThan(docs.indexOf('systemctl reload caddy'));
    expect(readFileSync(join(root, 'deploy/README.md'), 'utf8')).toContain('caddy/registry.caddy');
  });

  it('uses dev-registry in both workflow defaults and removes the retired-host claim', () => {
    const text = readFileSync(join(root, '.github/workflows/relay-conformance.yml'), 'utf8');
    const workflow = parse(text);
    expect(workflow.on.workflow_dispatch.inputs.relay_url.default).toBe(`${hosts[1]}/relay`);
    const step = workflow.jobs.conformance.steps.find(value => value.env?.CONFORMANCE_TARGET_URL);
    expect(step.env.CONFORMANCE_TARGET_URL).toBe("${{ github.event.inputs.relay_url || 'https://dev-registry.imajin.ai/relay' }}");
    expect(step.run).toContain('node scripts/relay-conformance-proxy.mjs');
    expect(text).toContain('no redirect hop (#3309)');
    expect(text).not.toContain('retired');
  });
});
