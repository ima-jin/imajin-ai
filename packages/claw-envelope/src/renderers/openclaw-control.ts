import type { ContextEnvelope, RenderedFile } from '../types';

export interface OpenClawControlOptions {
  publicOrigin: string;
  appId: string;
  keypairPath: string;
}

export function controlGateway(publicOrigin?: string) {
  return {
    bind: 'loopback', port: 18789,
    trustedProxies: ['127.0.0.1'],
    tailscale: { mode: 'off' },
    auth: {
      mode: 'trusted-proxy', allowTailscale: false,
      trustedProxy: {
        userHeader: 'x-imajin-did', requiredHeaders: ['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host'],
        allowLoopback: true, deviceAutoApprove: { enabled: false },
      },
    },
    controlUi: { dangerouslyDisableDeviceAuth: false, allowInsecureAuth: false,
      ...(publicOrigin ? { allowedOrigins: [publicOrigin] } : {}) },
    ...(publicOrigin ? { publicOrigin } : {}),
  };
}

export function controlFiles(envelope: ContextEnvelope, kernelBaseUrl: string, opts: OpenClawControlOptions): RenderedFile[] {
  const origin = new URL(opts.publicOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== opts.publicOrigin || origin.username || origin.password ||
      !/^[a-z0-9.-]+$/.test(origin.hostname)) throw new Error('Control UI requires an exact HTTPS DNS origin');
  if (!/^[a-zA-Z0-9_-]+$/.test(opts.appId)) throw new Error('Invalid registered app ID');
  if (!/^\/[a-zA-Z0-9_./-]+$/.test(opts.keypairPath) || opts.keypairPath.split('/').includes('..')) {
    throw new Error('Control UI requires an absolute agent keypair path');
  }
  return [
    { relativePath: 'openclaw/control-proxy.json', content: JSON.stringify({
      kernelBaseUrl, publicOrigin: opts.publicOrigin, appId: opts.appId, agentDid: envelope.agentDid,
      keypairPath: opts.keypairPath, port: 18790, gatewayPort: 18789,
    }, null, 2) + '\n' },
    { relativePath: 'openclaw/Caddyfile', content: `${origin.host} {
  reverse_proxy 127.0.0.1:18790 {
    header_up X-Forwarded-For {remote_host}
    header_up -X-Imajin-Did
    header_up -Authorization
    header_up -X-Acting-As
    header_up -X-Acting-For
  }
}
` },
  ];
}
