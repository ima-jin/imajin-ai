import { createHash } from 'node:crypto';
import type { RenderedTree } from './types';

export const OPENCLAW_NOTIFICATION_SCOPES = ['connection:request-received', 'chat:message'] as const;
export const OPENCLAW_MAIN_SESSION = 'agent:main:main';
export const OPENCLAW_PEER_SESSION_PREFIX = 'agent:main:imajin-peer:';

/** Non-secret, agent-bound identifiers shared by provisioning and the local sealer. */
export function openClawWakeReference(agentDid: string) {
  const hash = createHash('sha256').update(agentDid).digest('hex').toUpperCase();
  return { source: 'store', provider: 'default', id: `IMAJIN_AGENT_${hash}_WAKE_HOOK` } as const;
}

export function openClawWakePurpose(agentDid: string): string {
  return `openclaw-wake:${agentDid}`;
}

/** Core hooks.token accepts strings, not plugin SecretRef objects. */
export function openClawWakeTokenTemplate(agentDid: string): string {
  return '${' + openClawWakeReference(agentDid).id + '}';
}

function matchesWakeReference(value: unknown, agentDid: string): boolean {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  const reference = openClawWakeReference(agentDid);
  return Object.keys(ref).length === 3 && ref.source === reference.source
    && ref.provider === reference.provider && ref.id === reference.id;
}

function validNotifications(value: unknown, agentDid: string): boolean {
  if (!value || typeof value !== 'object') return false;
  const config = value as Record<string, unknown>;
  const scopes = config.injectScopes;
  return Array.isArray(scopes) && OPENCLAW_NOTIFICATION_SCOPES.every(scope => scopes.includes(scope))
    && config.targetSession === OPENCLAW_MAIN_SESSION && config.sessionPerWake === false
    && matchesWakeReference(config.hookToken, agentDid);
}

function only(value: unknown, expected: string): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === expected;
}

function validHooks(value: unknown, agentDid: string): boolean {
  if (!value || typeof value !== 'object') return false;
  const hooks = value as Record<string, unknown>;
  return hooks.enabled === true && hooks.token === openClawWakeTokenTemplate(agentDid)
    && only(hooks.allowedAgentIds, 'main') && hooks.allowRequestSessionKey === true
    && hooks.defaultSessionKey === OPENCLAW_MAIN_SESSION
    && Array.isArray(hooks.allowedSessionKeyPrefixes)
    && hooks.allowedSessionKeyPrefixes.length === 2
    && hooks.allowedSessionKeyPrefixes.includes(OPENCLAW_MAIN_SESSION)
    && hooks.allowedSessionKeyPrefixes.includes(OPENCLAW_PEER_SESSION_PREFIX);
}

/** Fail closed before a provision is reported rendered or a bundle is applied. */
export function verifyOpenClawNotifications(tree: RenderedTree, agentDid: string): void {
  const file = tree.files.find(file => file.relativePath === 'openclaw/openclaw.json');
  if (!file) throw new Error('OpenClaw notification configuration missing');
  const config = JSON.parse(file.content);
  const plugin = config?.plugins?.entries?.imajin;
  if (!validNotifications(plugin?.config?.wsNotifications, agentDid)
    || !validNotifications(plugin?.config?.agents?.main?.wsNotifications, agentDid)
    || plugin?.hooks?.allowConversationAccess !== true || !validHooks(config.hooks, agentDid)) {
    throw new Error('OpenClaw notification configuration missing or invalid');
  }
}
