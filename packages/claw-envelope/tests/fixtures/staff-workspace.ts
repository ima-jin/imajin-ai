import type { ContextEnvelopeInput, StaffWorkspaceInput, StaffWorkspaceConfig } from '../../src/index';

export const staffConfig: StaffWorkspaceConfig = {
  source: { repo: 'fixture-org/staff-policy', path: 'templates/staff-jin',
    commit: 'a'.repeat(40), connectorRef: 'github:work' },
  role: 'Fixture role', timezone: 'America/Toronto',
};

/** Synthetic fixture, NOT Artifact's staff template or replacement staff policy. */
export const staffWorkspace: StaffWorkspaceInput = {
  name: 'Fixture Jin', role: 'Fixture role', timezone: 'America/Toronto',
  templates: {
    'AGENTS.md': '# {{NAME}}\nFixture policy line — unchanged.\n{{OWNER_DID}} / {{AGENT_DID}}\n',
    'BOOTSTRAP.md': '# First run for {{NAME}}\nFixture question?\n',
    'HEARTBEAT.md': '# {{NAME}} heartbeat\n',
    'IDENTITY.md': '# {{NAME}}\nRole: {{ROLE}}\n',
    'MEMORY.md': '# Continuity for {{NAME}}\n',
    'README.md': '# {{NAME}} / {{ROLE}} / {{TIMEZONE}}\n',
    'SOUL.md': '# {{NAME}}\nFixture voice line — unchanged.\n',
    'USER.md': '# Human\nFixture human notes.\n',
  },
};

export const manifestWorkspace: StaffWorkspaceInput = {
  ...staffWorkspace,
  manifest: {
    version: 1,
    files: [
      ...Object.keys(staffWorkspace.templates).map(path => ({
        path, ownership: path === 'USER.md' || path === 'MEMORY.md' ? 'staff' as const : 'template' as const,
      })),
      { path: 'BOX.md', ownership: 'template' },
      { path: 'skills/imajin/SKILL.md', ownership: 'template' },
      { path: 'skills/imajin/support/example.json', ownership: 'template' },
      { path: 'skills/personal/SKILL.md', ownership: 'staff' },
    ],
  },
  templates: {
    ...staffWorkspace.templates,
    'BOX.md': '# {{NAME}} box\n{{OWNER_DID}} / {{AGENT_DID}}\n',
    'skills/imajin/SKILL.md': '# {{NAME}} skill\n{{OWNER_DID}} / {{AGENT_DID}}\n',
    'skills/imajin/support/example.json': '{"name":"{{NAME}}","owner":"{{OWNER_DID}}","agent":"{{AGENT_DID}}"}\n',
    'skills/personal/SKILL.md': '# Staff skill seed for {{NAME}}\n',
  },
};

export const staffInput: ContextEnvelopeInput = {
  agentDid: 'did:imajin:fixture-agent', ownerDid: 'did:imajin:fixture-owner', handle: 'fixture-jin',
  staffWorkspace,
  delegationGrants: [{ capability: 'messages:read', grantId: 'grant_fixture_live' }],
  intent: { scopes: ['messages:read'], busRoutes: [], purpose: 'Fixture only',
    brain: { placement: 'hosted', provider: 'fixture' } },
};
