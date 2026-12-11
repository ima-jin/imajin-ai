import { describe, expect, it } from 'vitest';
import { generateEnvelope } from '../../src/generate';
import { renderOpenClaw } from '../../src/renderers/openclaw';

const envelope = generateEnvelope({
  agentDid: 'did:imajin:box', ownerDid: 'did:imajin:org', handle: 'box',
  intent: { scopes: [], purpose: 'Owner box', brain: { placement: 'hosted', provider: 'local' }, busRoutes: [] },
});
const options = { publicOrigin: 'https://box.example', appId: 'app_box', keypairPath: '/home/imajin/.agent-box.json' };
const files = () => renderOpenClaw(envelope, { controlUi: options }).files;
const content = (path: string) => files().find(file => file.relativePath === `openclaw/${path}`)!.content;

describe('owner-box ingress render', () => {
  it('keeps gateway loopback-only with exact local proxy trust and device pairing on', () => {
    const gateway = JSON.parse(content('openclaw.json')).gateway;
    expect(gateway.bind).toBe('loopback');
    expect(gateway.port).toBe(18789);
    expect(gateway.trustedProxies).toEqual(['127.0.0.1']);
    expect(gateway.tailscale.mode).toBe('off');
    expect(gateway.auth.mode).toBe('trusted-proxy');
    expect(gateway.auth.trustedProxy).toMatchObject({
      userHeader: 'x-imajin-did', allowLoopback: true, deviceAutoApprove: { enabled: false },
    });
    expect(gateway.controlUi).not.toHaveProperty('dangerouslyDisableDeviceAuth');
    expect(gateway.auth.trustedProxy.requiredHeaders).toContain('x-forwarded-for');
    expect(gateway.controlUi).toEqual({
      allowInsecureAuth: false, allowedOrigins: [options.publicOrigin],
    });
    expect(gateway.auth).not.toHaveProperty('password');
    expect(gateway.auth).not.toHaveProperty('token');
  });
  it('renders non-secret proxy configuration and TLS routing exclusively to the auth proxy', () => {
    expect(JSON.parse(content('control-proxy.json'))).toEqual({
      ...options, kernelBaseUrl: 'https://jin.imajin.ai', agentDid: envelope.agentDid, port: 18790, gatewayPort: 18789,
    });
    const caddy = content('Caddyfile');
    expect(caddy).toContain('reverse_proxy 127.0.0.1:18790');
    expect(caddy).not.toContain(':18789');
    expect(caddy).toContain('header_up X-Forwarded-For {remote_host}');
    expect(caddy).toContain('header_up -X-Imajin-Did');
    expect(caddy).toContain('header_up -Authorization');
    expect(content('SETUP.md')).toContain('Merge the');
    expect(content('SETUP.md')).toContain('gateway');
    expect(content('SETUP.md')).toContain('device pairing');
    expect(renderOpenClaw(envelope, { controlUi: options }).manualSteps[0]).toContain('Imajin auth proxy');
  });
  it.each([
    { publicOrigin: 'http://box.example' }, { publicOrigin: 'https://box.example/path' },
    { publicOrigin: 'https://box.example/' }, { publicOrigin: 'https://user:pass@box.example' },
    { publicOrigin: 'https://[::1]' }, { appId: 'app\ninjection' }, { appId: '' },
    { keypairPath: 'relative.json' }, { keypairPath: '/home/../key.json' }, { keypairPath: '/home/a\nb' },
  ])('rejects invalid origin, app ID or key path %j', patch => {
    expect(() => renderOpenClaw(envelope, { controlUi: { ...options, ...patch } })).toThrow();
  });
  it('does not enable public authentication on an ordinary local render', () => {
    const local = renderOpenClaw(envelope);
    expect(local.files.some(file => file.relativePath.endsWith('control-proxy.json'))).toBe(false);
    const gateway = JSON.parse(local.files.find(file => file.relativePath.endsWith('openclaw.json'))!.content).gateway;
    expect(gateway).toEqual({ bind: 'loopback' });
  });
});
