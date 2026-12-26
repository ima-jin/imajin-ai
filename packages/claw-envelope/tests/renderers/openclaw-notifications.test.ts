import { describe, expect, it } from 'vitest';
import { generateEnvelope, renderOpenClaw, openClawWakeReference, verifyOpenClawNotifications } from '../../src';

const agentDid = 'did:imajin:staff';
function tree(ownerDid = 'did:imajin:personal') {
  return renderOpenClaw(generateEnvelope({
    agentDid, ownerDid, handle: 'staff-jin',
    intent: { scopes: [], purpose: 'Staff', brain: { placement: 'hosted', provider: 'local' }, busRoutes: [] },
  }));
}

describe('notification bundle contract', () => {
  it.each(['did:imajin:personal', 'did:imajin:org'])('renders only agent-bound refs for owner %s', ownerDid => {
    const rendered = tree(ownerDid);
    expect(() => verifyOpenClawNotifications(rendered, agentDid)).not.toThrow();
    const file = rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!;
    const document = JSON.parse(file.content);
    expect(document.plugins.entries.imajin.config.wsNotifications).toEqual({
      injectScopes: ['connection:request-received', 'chat:message'], targetSession: 'agent:main:main',
      sessionPerWake: false, hookToken: openClawWakeReference(agentDid),
    });
    expect(document.hooks.token).toBe('${' + openClawWakeReference(agentDid).id + '}');
    expect(document.hooks.defaultSessionKey).toBe('agent:main:main');
    expect(document.hooks.defaultSessionKey).toBe(document.plugins.entries.imajin.config.wsNotifications.targetSession);
    expect(document.hooks.allowedSessionKeyPrefixes).toEqual([document.hooks.defaultSessionKey, 'agent:main:imajin-peer:']);
    expect(document.plugins.entries.imajin.config.agents.main.wsNotifications)
      .toEqual(document.plugins.entries.imajin.config.wsNotifications);
    expect(document.plugins.entries.imajin.config.agents.main.actAs).toBe(ownerDid);
    expect(document.plugins.entries.imajin.config.agents.main.did).toBe(agentDid);
    const setup = rendered.files.find(file => file.relativePath === 'openclaw/SETUP.md')!.content;
    expect(setup).toContain(ownerDid);
    expect(setup).toContain('openclaw imajin seal-wake --agent main');
    expect(setup.indexOf('openclaw imajin seal-wake --agent main'))
      .toBeLessThan(setup.indexOf('node gateway-with-wake.mjs'));
    expect(setup).not.toContain('IMAJIN_AGENT_TOKEN');
    expect(setup).not.toContain('node seal-wake-hook.mjs');
    expect(rendered.files.some(file => file.relativePath.includes('seal-wake-hook'))).toBe(false);
    expect(setup).toContain('/auth/api/agents/provision/{id}/bundle');
    expect(openClawWakeReference('did:imajin:other').id).not.toBe(openClawWakeReference(agentDid).id);
  });

  it.each([undefined, null, '', 'hook:', 'agent:other:main', 1])(
    'rejects a missing or invalid default session %j with the main and peer prefix list', defaultSessionKey => {
      const rendered = tree();
      const file = rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!;
      const doc = JSON.parse(file.content);
      doc.hooks.defaultSessionKey = defaultSessionKey;
      file.content = JSON.stringify(doc);
      expect(() => verifyOpenClawNotifications(rendered, agentDid))
        .toThrow('OpenClaw notification configuration missing or invalid');
    },
  );

  it.each([
    undefined, null, '', ['agent:main:main'], ['agent:main:imajin-peer:'],
    ['agent:main:main', 'agent:main:'], ['agent:main:main', 'agent:other:imajin-peer:'],
    ['agent:main:main', 'agent:main:imajin-peer:conversation'],
    ['agent:main:main', 'agent:main:main'],
    ['agent:main:main', 'agent:main:imajin-peer:', 'agent:other:'],
  ].map(prefixes => ({ prefixes })))('rejects missing, narrowed, or over-broad peer admission $prefixes', ({ prefixes }) => {
    const rendered = tree();
    const file = rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!;
    const doc = JSON.parse(file.content);
    doc.hooks.allowedSessionKeyPrefixes = prefixes;
    file.content = JSON.stringify(doc);
    expect(() => verifyOpenClawNotifications(rendered, agentDid))
      .toThrow('OpenClaw notification configuration missing or invalid');
  });

  it('requires startup and a DM wake after sealing, not just config validation', () => {
    const rendered = tree();
    const setup = rendered.files.find(file => file.relativePath === 'openclaw/SETUP.md')!.content;
    const startupCheck = 'After sealing, confirm the gateway actually starts and remains running';
    expect(setup.indexOf(startupCheck)).toBeGreaterThan(setup.indexOf('openclaw imajin seal-wake --agent main'));
    expect(setup).toContain('`config validate` alone is\nnot sufficient');
    expect(setup).toContain('Once startup succeeds, send a DM to this agent and confirm it wakes in\n`agent:main:main`');
    expect(rendered.manualSteps).toContainEqual(expect.stringContaining('confirm the gateway actually starts and a DM wakes the agent'));
  });

  it('rejects a missing config file and wrong agent reference', () => {
    expect(() => verifyOpenClawNotifications({ ...tree(), files: [] }, agentDid)).toThrow();
    expect(() => verifyOpenClawNotifications(tree(), 'did:imajin:other')).toThrow();
  });

  it.each([
    'block', 'scopes', 'connection', 'chat', 'session', 'freshSession', 'hookToken', 'literal',
    'provider', 'source', 'id', 'extra', 'hooks', 'gatewayToken', 'enabled', 'agentIds', 'requestKey', 'prefixes',
    'agentBlock', 'conversationAccess', 'coreSecretRef', 'coreLiteral', 'coreWrongEnv', 'corePrefix',
  ])('refuses invalid notification rule %s', rule => {
    const rendered = tree();
    const file = rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!;
    const doc = JSON.parse(file.content);
    const notifications = doc.plugins.entries.imajin.config.wsNotifications;
    const mutations: Record<string, () => void> = {
      block: () => { delete doc.plugins.entries.imajin.config.wsNotifications; },
      scopes: () => { notifications.injectScopes = null; },
      connection: () => { notifications.injectScopes = ['chat:message']; },
      chat: () => { notifications.injectScopes = ['connection:request-received']; },
      session: () => { notifications.targetSession = 'agent:other:main'; },
      freshSession: () => { notifications.sessionPerWake = true; },
      hookToken: () => { delete notifications.hookToken; },
      literal: () => { notifications.hookToken = openClawWakeReference(agentDid).id; },
      provider: () => { notifications.hookToken.provider = 'other'; },
      source: () => { notifications.hookToken.source = 'env'; },
      id: () => { notifications.hookToken.id = 'FAKE_SECRET_REF'; },
      extra: () => { notifications.hookToken.value = 'FAKE_SECRET_REF'; },
      hooks: () => { delete doc.hooks; },
      gatewayToken: () => { delete doc.hooks.token; },
      enabled: () => { doc.hooks.enabled = false; },
      agentIds: () => { doc.hooks.allowedAgentIds = ['other']; },
      requestKey: () => { doc.hooks.allowRequestSessionKey = false; },
      prefixes: () => { doc.hooks.allowedSessionKeyPrefixes = ['agent:other:']; },
      agentBlock: () => { delete doc.plugins.entries.imajin.config.agents.main.wsNotifications; },
      conversationAccess: () => { delete doc.plugins.entries.imajin.hooks; },
      coreSecretRef: () => { doc.hooks.token = openClawWakeReference(agentDid); },
      coreLiteral: () => { doc.hooks.token = openClawWakeReference(agentDid).id; },
      coreWrongEnv: () => { doc.hooks.token = '${OTHER_STORE_ENTRY}'; },
      corePrefix: () => { doc.hooks.token = 'prefix' + doc.hooks.token; },
    };
    mutations[rule]();
    file.content = JSON.stringify(doc);
    expect(() => verifyOpenClawNotifications(rendered, agentDid)).toThrow();
  });
});
