import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { GET } from '../route';
import { renderSpecRoute } from '@/src/lib/kernel/__tests__/spec-route-test-helpers';
import { connectionSlot } from '@/src/lib/kernel/connection-slots';
import { patBinding } from '@/src/lib/github/pat-binding';
import { connectorUiScopes, scopeReleaseClass } from '@/src/lib/kernel/scope-projections';

let spec: ReturnType<typeof parse>;

beforeAll(async () => {
  const { res, body } = await renderSpecRoute(() => Promise.resolve(GET()), import.meta.url);
  expect(res.status).toBe(200);
  expect(res.headers.get('Content-Type')).toBe('text/yaml');
  spec = parse(body);
});
afterAll(() => vi.restoreAllMocks());

describe('GET /github/api/spec', () => {
  it('serves a valid OpenAPI document', async () => {
    await expect(SwaggerParser.validate(structuredClone(spec))).resolves.toBeDefined();
  });

  it('documents every exported HTTP method under github/api, including anonymous spec discovery', () => {
    const apiRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
    const routes = readdirSync(apiRoot, { recursive: true, encoding: 'utf8' })
      .filter(file => file.endsWith('/route.ts'));
    const livePaths: string[] = [];
    for (const file of routes) {
      const path = `/api/${file.slice(0, -'/route.ts'.length)}`;
      livePaths.push(path);
      const source = readFileSync(join(apiRoot, file), 'utf8');
      const exports = [...source.matchAll(/export (?:async )?(?:function (\w+)|const (\w+)|const \{([^}]+)\})/g)];
      const methods = exports.flatMap(([, fn, value, destructured]) =>
        (fn ?? value ?? destructured).split(',').map(name => name.trim()))
        .filter(name => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(name));
      expect(methods.length, file).toBeGreaterThan(0);
      for (const method of methods) {
        expect(spec.paths[path]?.[method.toLowerCase()], `${method} ${path}`).toBeDefined();
      }
    }
    expect(Object.keys(spec.paths).sort()).toEqual(livePaths.sort());
    expect(spec.paths['/api/spec'].get.security).toEqual([]);
  });
});

describe('published PAT contract', () => {
  it('publishes a non-cached labels-only listing without accepting custody input', () => {
    const operation = spec.paths['/api/pats'].get;
    expect(operation.operationId).toBe('githubListPats');
    expect(operation.security).toBeUndefined();
    expect(operation.parameters).toBeUndefined();
    expect(operation.requestBody).toBeUndefined();
    const response = operation.responses['200'];
    expect(response.headers['Cache-Control'].schema.const).toBe('no-store');
    const schema = response.content['application/json'].schema;
    expect(schema.required).toEqual(['pats']);
    expect(Object.keys(schema.properties)).toEqual(['pats']);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.pats.type).toBe('array');
    const item = schema.properties.pats.items;
    const sealed = spec.paths['/api/pats'].post.responses['201'].content['application/json'].schema;
    expect(item.required).toEqual(sealed.required);
    expect(Object.keys(item.properties)).toEqual(['label', 'audienceDid']);
    expect(item.additionalProperties).toBe(false);
    expect(item.properties.label).toMatchObject({
      type: 'string', minLength: 1, maxLength: 64,
      pattern: spec.paths['/api/pats'].post.requestBody.content['application/json'].schema.properties.label.pattern,
    });
    const targetDid = item.properties.audienceDid.example;
    expect(patBinding({ type: 'dids', values: [targetDid] })).toEqual({ label: 'agent-two', targetDid });
    expect(item.properties.audienceDid.description).toContain('did:imajin:github-pat:<label>');
  });

  it.each([
    ['personal', 'the personal DID in personal context'],
    ['org', 'the authorized org DID selected by x-acting-as'],
  ])('documents listing isolation and the direct human guard in %s context', (_context, owner) => {
    const description = spec.paths['/api/pats'].get.description;
    for (const text of [
      "caller's verified acting DID", owner, 'never the raw personal session DID instead',
      'non-human and acting-for callers receive 403', 'never unseals credentials',
      'ready or pending-grant', 'removed, absent and unverifiable credentials are omitted',
    ]) expect(description).toContain(text);
  });

  it('documents listing failures without returning custody exception details', () => {
    const responses = spec.paths['/api/pats'].get.responses;
    expect(Object.keys(responses)).toEqual(['200', '401', '403', '503', 'default']);
    expect(responses['401'].description).toBe('Authentication required');
    expect(responses['403'].description).toBe('A direct human owner session is required');
    expect(responses['503'].description).toBe('PAT listing unavailable');
    expect(responses.default.description).toContain('shared auth refusal statuses are preserved');
    for (const status of ['401', '403', '503', 'default']) {
      expect(responses[status].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/Error' });
    }
  });

  it('requires only the actual body fields, with a write-only bounded token and no slot query', () => {
    const path = spec.paths['/api/pats'];
    const operation = path.post;
    const body = operation.requestBody;
    const schema = body.content['application/json'].schema;
    expect(body.required).toBe(true);
    expect(schema.required).toEqual(['label', 'token']);
    expect(Object.keys(schema.properties).sort()).toEqual(['label', 'token']);
    expect(schema.properties.token).toEqual({
      type: 'string', minLength: 1, maxLength: 4096, writeOnly: true,
    });
    expect(path.parameters).toBeUndefined();
    expect(operation.parameters).toBeUndefined();
    expect(spec.security).toEqual([{ cookieAuth: [] }]);
  });

  it.each([
    ['a', true], ['0', true], ['agent-two_1', true], ['a'.repeat(64), true],
    ['', false], ['a'.repeat(65), false], ['UPPER', false], ['-agent', false],
    ['_agent', false], ['a b', false], ['../other', false], ['é', false],
  ])('publishes the same label rule as custody for %j', (label, valid) => {
    const schema = spec.paths['/api/pats'].post.requestBody.content['application/json'].schema.properties.label;
    expect(schema).toMatchObject({ type: 'string', minLength: 1, maxLength: 64 });
    expect(new RegExp(schema.pattern).test(label)).toBe(valid);
    if (valid) expect(connectionSlot(label)).toBe(label);
    else expect(() => connectionSlot(label)).toThrow();
  });

  it('returns only the label and its binding audience at 201', () => {
    const schema = spec.paths['/api/pats'].post.responses['201'].content['application/json'].schema;
    expect(schema.required).toEqual(['label', 'audienceDid']);
    expect(Object.keys(schema.properties).sort()).toEqual(['audienceDid', 'label']);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.audienceDid.description).toContain('did:imajin:github-pat:<label>');
    const targetDid = schema.properties.audienceDid.example;
    expect(patBinding({ type: 'dids', values: [targetDid] })).toEqual({ label: 'agent-two', targetDid });
  });

  it.each([
    ['personal', 'the personal DID in personal context'],
    ['org', 'the authorized org DID selected by x-acting-as'],
  ])('explains custody under the verified %s owner', (_context, expected) => {
    const description = spec.paths['/api/pats'].post.description;
    expect(description).toContain("caller's verified acting DID");
    expect(description).toContain(expected);
    expect(description).toContain('never the raw personal session DID instead');
    expect(description).toContain('The token is never returned');
  });

  it('documents every emitted error status and each validation or custody failure', () => {
    const responses = spec.paths['/api/pats'].post.responses;
    expect(Object.keys(responses)).toEqual(['201', '400', '401', '403']);
    for (const message of [
      'label and token are required', 'missing/non-string fields', 'empty token',
      'token over 4096 characters', 'Invalid PAT label', 'PAT storage unavailable',
      'malformed JSON', 'storage',
    ]) expect(responses['400'].description).toContain(message);
    expect(responses['401'].description).toBe('Authentication required');
    expect(responses['403'].description).toBe('A direct human owner session is required');
    expect(spec.paths['/api/pats'].post.description).toContain('non-human and acting-for callers receive 403');
    for (const status of ['400', '401', '403']) {
      expect(responses[status].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/Error' });
    }
    expect(spec.components.schemas.Error.required).toEqual(['error']);
  });

  it('binds exactly one PAT through the grant audience without inventing permission lists', () => {
    const description = spec.paths['/api/pats'].post.description;
    for (const text of [
      'github:read', 'github:write', 'exactly one PAT',
      '{"type":"dids","values":["did:imajin:github-pat:<label>"]}',
      'The fine-grained PAT is the permission set', 'not grant-side permission lists',
      'GitHub enforces what the PAT allows',
    ]) expect(description).toContain(text);
  });

  it('warns that github:actions cannot take effect, matching the never-class projection', () => {
    expect(spec.paths['/api/pats'].post.description)
      .toContain('github:actions is a never-class scope and cannot take effect');
    expect(scopeReleaseClass('github', 'github:actions')).toBe('never');
    expect(connectorUiScopes('github').map(scope => scope.name)).not.toContain('github:actions');
  });
});

describe('published organization installation contracts', () => {
  it('documents the org-admin and direct-session boundary for both methods', () => {
    const { get, post } = spec.paths['/api/installations'];
    expect(get.description).toContain('current owner/admin membership and github service authority');
    expect(get.description).toContain('verified acting org DID, never the personal session DID');
    for (const operation of [get, post]) {
      expect(operation.description.toLowerCase()).toContain('personal,');
      expect(operation.description).toContain('non-human, acting-for and Authorization-header callers are refused');
      expect(operation.responses['401'].description).toBe('Authentication required');
      expect(operation.responses['403'].description).toContain('current owner or admin session');
      expect(operation.responses.default.description).toContain('shared auth refusal statuses are preserved');
    }
  });

  it('documents exact-slot non-secret status with its no-store response', () => {
    const operation = spec.paths['/api/installations'].get;
    expect(operation.parameters).toEqual([{ $ref: '#/components/parameters/slot' }]);
    const response = operation.responses['200'];
    expect(response.headers['Cache-Control'].schema.const).toBe('no-store');
    const schema = response.content['application/json'].schema;
    const fields = ['ownerDid', 'slot', 'credentialStatus', 'activeScopes', 'canManage'];
    expect(schema.required).toEqual(fields);
    expect(Object.keys(schema.properties)).toEqual(fields);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.credentialStatus.enum).toEqual(['absent', 'ready', 'pending-grant', 'unverifiable']);
    expect(operation.responses['400'].description).toContain('Installation status unavailable');
  });

  it('publishes the actual setup body, response, and sanitized failures', () => {
    const operation = spec.paths['/api/installations'].post;
    expect(operation.parameters).toBeUndefined();
    const schema = operation.requestBody.content['application/json'].schema;
    expect(schema.required).toEqual(['appId', 'installationId', 'privateKeyPem']);
    for (const id of ['appId', 'installationId']) {
      expect(schema.properties[id]).toEqual({ type: 'string', pattern: '^[1-9]\\d{0,19}$' });
    }
    expect(schema.properties.privateKeyPem).toMatchObject({ type: 'string', maxLength: 16384, writeOnly: true });
    expect(schema.properties.privateKeyPem.description).toContain('at least 2048 bits');
    expect(schema.properties.slot).toEqual(spec.components.parameters.slot.schema);
    const result = operation.responses['201'].content['application/json'].schema;
    expect(result.required).toEqual(['slot', 'audienceDid']);
    expect(Object.keys(result.properties)).toEqual(['slot', 'audienceDid']);
    expect(result.additionalProperties).toBe(false);
    expect(result.properties.audienceDid.description).toContain('did:imajin:github-installation:<slot>');
    for (const message of [
      'Valid appId, installationId, privateKeyPem and slot required',
      'Invalid connection slot', 'GitHub installation setup unavailable',
    ]) expect(operation.responses['400'].description).toContain(message);
  });
});
