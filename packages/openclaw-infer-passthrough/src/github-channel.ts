import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { readAgentCredential } from './agent-handler.js';
import { hasLocalPeerUid } from './local-peer.mjs';

export interface GithubChannelConfig {
  port: number;
  pluginUid: number;
  agentUid: number;
  bridgeUid: number;
}

export function githubChannelConfig(value: unknown): GithubChannelConfig {
  const config = value as GithubChannelConfig | undefined;
  if (!config || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      ![config.pluginUid, config.agentUid, config.bridgeUid].every(uid => Number.isSafeInteger(uid) && uid >= 0) ||
      config.pluginUid !== config.agentUid) throw new Error('Invalid GitHub local channel configuration');
  return { port: config.port, pluginUid: config.pluginUid, agentUid: config.agentUid, bridgeUid: config.bridgeUid };
}

function channelResponse(config: GithubChannelConfig): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let authenticated = false;
    const verified = () => { authenticated = true; };
    const refuse = () => reject(new Error('GitHub plugin token unavailable'));
    const pending = request({
      host: '127.0.0.1', port: config.port, path: '/github-credential', method: 'POST',
      agent: false, headers: { 'Content-Length': '0', 'Cache-Control': 'no-store' },
    }, response => {
      if (!authenticated) { response.destroy(); refuse(); return; }
      void readChannelResponse(response).then(resolve, refuse);
    });
    // Absolute deadline, not a resettable inactivity timer.
    const timeout = setTimeout(() => { pending.destroy(); refuse(); }, 25_000);
    pending.on('close', () => clearTimeout(timeout));
    pending.on('error', refuse);
    pending.on('socket', socket => {
      socket.once('connect', () => { void authenticatePlugin(socket, pending, config.pluginUid, verified, refuse); });
    });
  });
}

async function authenticatePlugin(
  socket: Socket, pending: ClientRequest, uid: number, verified: () => void, refuse: () => void,
): Promise<void> {
  if (await hasLocalPeerUid(socket, [uid])) { verified(); pending.end(); }
  else { pending.destroy(); refuse(); }
}

async function readChannelResponse(response: IncomingMessage): Promise<unknown> {
  if (response.statusCode !== 200) { response.destroy(); throw new Error('Plugin refused'); }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 16_384) { response.destroy(); throw new Error('Plugin response invalid'); }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function loadGithubChannelFile(path?: string): GithubChannelConfig | undefined {
  let raw: string;
  try { raw = readFileSync(path ?? '/etc/imajin/github-box/channel.json', 'utf8'); }
  catch (error) {
    if (!path && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('Invalid or unavailable GitHub local channel configuration');
  }
  try { return githubChannelConfig(JSON.parse(raw)); }
  catch { throw new Error('Invalid or unavailable GitHub local channel configuration'); }
}

/** Request-local reference only: the plugin owns identity, mint, cache and refresh. */
export async function pluginGithubCredential(config: GithubChannelConfig | undefined, req: IncomingMessage): Promise<string> {
  if (!config || !await hasLocalPeerUid(req.socket, [config.agentUid, config.bridgeUid])) {
    throw new Error('GitHub local user refused');
  }
  const value = await channelResponse(config) as { token?: unknown; expiresAt?: unknown } | null;
  if (!value || typeof value.token !== 'string' || typeof value.expiresAt !== 'number' ||
      !Number.isFinite(value.expiresAt) || value.expiresAt <= Date.now()) {
    throw new Error('GitHub plugin token missing or expired');
  }
  if ('status' in readAgentCredential({ authorization: `Bearer ${value.token}` }, false)) {
    throw new Error('GitHub plugin token invalid or expired');
  }
  return value.token;
}
