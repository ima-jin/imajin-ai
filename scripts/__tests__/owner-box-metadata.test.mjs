import { expect, it } from 'vitest';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { installMessage, validateSteps } from '../../deploy/owner-box/install-contract.mjs';
import { fictionalSteps } from './fixtures/fictional-install-steps.mjs';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

it('publishes access observations and owner-only status codes in the kernel spec', () => {
  const spec = parse(readFileSync(new URL('../../apps/kernel/api-spec/auth.yaml', import.meta.url), 'utf8'));
  const detail = spec.paths['/api/agents/instances/{id}'].get;
  expect(detail.responses['401']).toBeDefined();
  expect(detail.responses['403'].description).toContain('actingFor');
  const report = spec.paths['/api/agents/instances/{id}/install/report'].post;
  expect(report.description).toContain('imajin.owner-box.install.v3');
  expect(report.description).toContain('ssh-keys');
  expect(report.description).toContain('tailnet-join');
  expect(report.description).toContain('ssh-reachable');
  expect(report.requestBody.content['application/json'].schema.properties.observation.additionalProperties).toBe(false);
});

const manifest = steps => ({ version: 1, steps });
const step = patch => [{ name: 'sample', ...patch }];
const check = patch => ({ check: { kind: 'step-status', step: 'sample', maxAgeSeconds: 60, ...patch } });
const fix = value => ({ who: 'kernel', fix: value });

it('accepts detached plain steps and all optional metadata fields in stable key order', () => {
  const input = manifest(structuredClone(fictionalSteps));
  const result = validateSteps(input);
  expect(result).toEqual(fictionalSteps);
  expect(result).not.toBe(input.steps);
  expect(result[1].check).not.toBe(input.steps[1].check);
  expect(result[1].fix).not.toBe(input.steps[1].fix);
  expect(Object.keys(result[1])).toEqual(['name', 'label', 'check', 'who', 'fix']);
});

it.each([
  { label: 'Only a label' }, check({}), { who: 'Jin' },
  { who: 'Jin', fix: { action: 'instance:redeploy' } },
  { who: 'owner', fix: { href: '/jin#approvals' } },
  { who: 'did:web:example.com', fix: { href: 'https://example.com/setup' } },
  { who: 'did:imajin:actor', fix: { action: 'request-grant' } },
  check({ maxAgeSeconds: 1 }), check({ maxAgeSeconds: 86400 }),
])('accepts optional metadata without synthesizing missing fields %j', patch => {
  expect(validateSteps(manifest(step(patch)))).toEqual(step(patch));
});

it.each([
  null, [], {}, { version: 2, steps: [{ name: 'sample' }] },
  { version: 1, steps: [] }, { version: 1, steps: 'sample' },
  { version: 1, steps: Array.from({ length: 33 }, (_, i) => ({ name: `step-${i}` })) },
  { version: 1, steps: [{ name: 'sample' }], shell: 'no' },
  manifest([{}]), manifest([[]]), manifest([null]), manifest([{ name: 1 }]),
  manifest([{ name: 'sample' }, { name: 'sample' }]),
  ...['fetch', 'render', 'install', 'ssh-keys', 'tailnet-join', 'ssh-reachable',
    '../sample', 'Sample', 'bad\nstep', 'a'.repeat(65)].map(name => manifest([{ name }])),
])('rejects malformed, unbounded, duplicate and reserved declarations %j', input => {
  expect(() => validateSteps(input)).toThrow();
});

it.each([
  { root: true }, { label: '' }, { label: '   ' }, { label: null },
  { label: 'a'.repeat(161) }, { label: 'bad\nlabel' }, { label: 'bad\u007flabel' },
  { check: null }, { check: [] }, check({ kind: 'shell' }), check({ command: 'no' }),
  check({ step: 'missing' }), check({ step: 'fetch' }), check({ step: null }),
  check({ maxAgeSeconds: 0 }), check({ maxAgeSeconds: -1 }), check({ maxAgeSeconds: 86401 }),
  check({ maxAgeSeconds: 1.5 }), check({ maxAgeSeconds: '60' }), check({ maxAgeSeconds: undefined }),
  { who: 'jin' }, { who: null }, { who: 1 }, { who: 'did:' }, { who: 'did:imajin:bad actor' },
  { who: `did:imajin:${'a'.repeat(201)}` },
  { fix: { href: '/profile/edit' } }, { who: 'owner', fix: { action: 'instance.redeploy' } },
  fix(null), fix([]), fix({}), fix({ href: '/jin', action: 'instance.redeploy' }),
  fix({ href: '/jin', shell: 'no' }), fix({ action: '' }), fix({ action: 'sh command' }),
  fix({ action: 'instance;redeploy' }), fix({ action: 'a'.repeat(101) }),
  ...['', ' ', 'javascript:alert(1)', 'data:text/plain,no', 'http://example.com',
    '//example.com', '/%2fexample.com', '/\\example.com', '/%5cexample.com',
    '/bad%0apath', '/bad path', '/%', 'https://user:pass@example.com',
    'https://%75ser@example.com', `/${'a'.repeat(512)}`].map(href => fix({ href })),
])('refuses unsafe/unknown metadata without reflecting values %j', patch => {
  expect(() => validateSteps(manifest(step(patch)))).toThrow();
});

it('preserves the exact v1 wire tuple when no declaration is attached', () => {
  expect(installMessage({ instanceId: 'i', template: 't', requestId: 'q', runId: 'r',
    step: 'fetch', status: 'started', at: 'a', nonce: 'n' }))
    .toBe('["imajin.owner-box.install.v1","i","t","q","r","fetch","started","a","n"]');
});

it('binds every declaration field and list order, independent of JSONB object-key order', () => {
  const keys = generateKeyPairSync('ed25519');
  const input = { instanceId: 'i', template: 't', requestId: 'q', runId: 'r',
    step: 'fetch', status: 'ok', at: 'a', nonce: 'n', steps: fictionalSteps };
  const signature = sign(null, Buffer.from(installMessage(input)), keys.privateKey);
  const valid = value => verify(null, Buffer.from(installMessage(value)), keys.publicKey, signature);
  expect(JSON.parse(installMessage(input))[0]).toBe('imajin.owner-box.install.v2');
  const reorder = value => {
    if (Array.isArray(value)) return value.map(reorder);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reorder(v)]));
    return value;
  };
  expect(valid(reorder(input))).toBe(true);
  for (const patch of [
    steps => { steps[1].label = 'Changed'; },
    steps => { steps[1].who = 'Jin'; },
    steps => { steps[1].fix.action = 'other.action'; },
    steps => { steps[1].check.maxAgeSeconds = 600; },
    steps => { steps[1].check.step = 'runtime'; },
    steps => { steps[0].name = 'other'; },
    steps => { steps.reverse(); },
  ]) {
    const changed = structuredClone(input);
    patch(changed.steps);
    expect(valid(changed)).toBe(false);
  }
  const legacy = { ...input };
  delete legacy.steps;
  expect(valid(legacy)).toBe(false);
  expect(() => installMessage({ ...input, steps: null })).toThrow();
});
