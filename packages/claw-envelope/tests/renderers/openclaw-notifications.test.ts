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
    expect(document.hooks.token).toEqual(openClawWakeReference(agentDid));
    expect(document.plugins.entries.imajin.config.agents.main.wsNotifications)
      .toEqual(document.plugins.entries.imajin.config.wsNotifications);
    expect(document.plugins.entries.imajin.config.agents.main.actAs).toBe(ownerDid);
    expect(document.plugins.entries.imajin.config.agents.main.did).toBe(agentDid);
    const setup = rendered.files.find(file => file.relativePath === 'openclaw/SETUP.md')!.content;
    expect(setup).toContain(ownerDid);
    expect(setup).toContain('node seal-wake-hook.mjs');
    expect(setup).toContain('/auth/api/agents/provision/{id}/bundle');
    expect(openClawWakeReference('did:imajin:other').id).not.toBe(openClawWakeReference(agentDid).id);
  });

  it('rejects a missing config file and wrong agent reference', () => {
    expect(() => verifyOpenClawNotifications({ ...tree(), files: [] }, agentDid)).toThrow();
    expect(() => verifyOpenClawNotifications(tree(), 'did:imajin:other')).toThrow();
  });

  it.each([
    'block', 'scopes', 'connection', 'chat', 'session', 'freshSession', 'hookToken', 'literal',
    'provider', 'source', 'id', 'extra', 'hooks', 'gatewayToken', 'enabled', 'agentIds', 'requestKey', 'prefixes',
    'agentBlock', 'conversationAccess',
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
    };
    mutations[rule]();
    file.content = JSON.stringify(doc);
    expect(() => verifyOpenClawNotifications(rendered, agentDid)).toThrow();
  });
});
