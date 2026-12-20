import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export const fixtureOrigin = 'https://mcp.example.test';
export const fixtureResource = `${fixtureOrigin}/mcp`;
const opaque = () => randomBytes(32).toString('base64url');
const localFetch = globalThis.fetch;
export async function oauthMcpFixture() {
  const state = {
    code: opaque(), access: opaque(), refresh: opaque(), challenge: '', redirect: '', scopes: 'read',
    calls: [] as string[], tokenForms: [] as URLSearchParams[], revoked: 0,
    resourceOverride: '', issuerOverride: '', authMethods: ['none'], challengeMethods: ['S256'],
    redirectMetadata: false, echo: false, expiresIn: 3600, grantedScope: undefined as string | undefined,
    omitHint: false, repeatTool: false, nextCursor: false, failRevoke: false,
    tokenWait: undefined as undefined | (() => Promise<void>),
    eventResult: undefined as undefined | Record<string, unknown>,
  };
  type Reply = (value: unknown, status?: number) => void;
  function resource(response: ServerResponse, reply: Reply) {
      if (state.redirectMetadata) { response.writeHead(302, { Location: `${fixtureOrigin}/other` }); response.end(); return; }
      reply({ resource: state.resourceOverride || fixtureResource, authorization_servers: [`${fixtureOrigin}/issuer`], scopes_supported: ['read', 'propose', 'act'] });
  }
  function metadata(reply: Reply) {
      reply({
        issuer: state.issuerOverride || `${fixtureOrigin}/issuer`, authorization_endpoint: `${fixtureOrigin}/authorize`,
        token_endpoint: `${fixtureOrigin}/token`, registration_endpoint: `${fixtureOrigin}/register`,
        revocation_endpoint: `${fixtureOrigin}/revoke`, code_challenge_methods_supported: state.challengeMethods,
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: state.authMethods,
      });
  }
  function register(text: string, reply: Reply) {
      const registration = JSON.parse(text);
      if (registration.token_endpoint_auth_method !== 'none' || registration.client_secret) { reply({}, 400); return; }
      state.redirect = registration.redirect_uris[0];
      reply({ client_id: 'local-public-client', redirect_uris: [state.redirect], token_endpoint_auth_method: 'none' }, 201);
  }
  async function token(text: string, reply: Reply) {
      const form = new URLSearchParams(text); state.tokenForms.push(form);
      if (state.tokenWait) await state.tokenWait();
      if (form.get('resource') !== fixtureResource || form.has('client_secret') || form.get('client_id') !== 'local-public-client') {
        reply({}, 400); return;
      }
      if (form.get('grant_type') === 'authorization_code') {
        const valid = form.get('code') === state.code && form.get('redirect_uri') === state.redirect
          && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === state.challenge;
        if (!valid) { reply({}, 400); return; }
        state.code = opaque();
      } else if (form.get('refresh_token') !== state.refresh) { reply({}, 400); return; }
      state.access = opaque(); state.refresh = opaque();
      reply({ access_token: state.access, refresh_token: state.refresh, token_type: 'Bearer',
        expires_in: state.expiresIn, scope: state.grantedScope ?? state.scopes });
  }
  function mcp(request: IncomingMessage, response: ServerResponse, text: string, reply: Reply) {
      if (request.method === 'GET') { reply({}, 405); return; }
      if (!request.headers.authorization) {
        response.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${fixtureOrigin}/resource"` }); response.end(); return;
      }
      if (request.headers.authorization !== `Bearer ${state.access}`) { reply({}, 401); return; }
      const rpc = JSON.parse(text);
      if (rpc.method === 'notifications/initialized') { response.writeHead(202); response.end(); return; }
      let result: object = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'local', version: '1' } };
      if (rpc.method === 'tools/list') {
        result = { tools: [
          { name: 'read_record', ...(state.omitHint ? {} : { annotations: { readOnlyHint: true } }) },
          { name: state.repeatTool ? 'read_record' : 'write_record', annotations: { readOnlyHint: false } },
        ], ...(state.nextCursor ? { nextCursor: 'again' } : {}) };
      }
      if (rpc.method === 'tools/call') result = state.eventResult ?? { content: [{ type: 'text', text: state.echo ? state.access : 'local result' }] };
      reply({ jsonrpc: '2.0', id: rpc.id, result });
  }
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString();
    const path = new URL(request.url!, fixtureOrigin).pathname;
    const reply: Reply = (value, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value));
    };
    state.calls.push(`${request.method} ${path}`);
    switch (path) {
      case '/resource': resource(response, reply); break;
      case '/.well-known/oauth-authorization-server/issuer': metadata(reply); break;
      case '/register': register(text, reply); break;
      case '/token': await token(text, reply); break;
      case '/revoke': state.revoked++; reply({}, state.failRevoke ? 503 : 200); break;
      case '/mcp': mcp(request, response, text, reply); break;
      default: reply({}, 404);
    }
  }
  const server = createServer((request, response) => { void handle(request, response).catch(() => { response.writeHead(500); response.end(); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    state,
    fetch: (url: string, init: RequestInit = {}) => localFetch(url.replace(fixtureOrigin, origin), { ...init, redirect: 'manual' }),
    close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }),
  };
}
