import { describe, expect, it } from 'vitest';
import { generateEnvelope, renderOpenClaw, validateStaffWorkspaceConfig } from '../src';
import { staffConfig, staffInput, staffWorkspace } from './fixtures/staff-workspace';

describe('staff template configuration', () => {
  it('accepts a full immutable pin and strips unrecognized fields', () => {
    expect(validateStaffWorkspaceConfig({ ...staffConfig, token: 'not-a-credential' })).toEqual(staffConfig);
  });
  it.each([
    null, [], {}, { ...staffConfig, source: null },
    { ...staffConfig, role: '' }, { ...staffConfig, role: 'x'.repeat(201) },
    { ...staffConfig, timezone: '' }, { ...staffConfig, timezone: 'Invalid/Timezone' },
    ...[
      { repo: 'https://github.com/org/repo' }, { repo: 'org/..' },
      { path: '../templates' }, { path: '/templates' }, { path: 'templates//staff' },
      { path: 'x'.repeat(257) }, { path: 'templates?ref=main' },
      { commit: 'main' }, { commit: 'a'.repeat(39) }, { commit: 'z'.repeat(40) },
      { connectorRef: 'github:other/owner' }, { connectorRef: '' },
    ].map(source => ({ ...staffConfig, source: { ...staffConfig.source, ...source } })),
  ])('rejects malformed or mutable source configuration %#', value => {
    expect(() => validateStaffWorkspaceConfig(value)).toThrow();
  });

  it('keeps the Artifact-owned canon section verbatim and never adds Imajin canon', () => {
    const fixtureCanon = '\n## Fixture canon\nArtifact OS is canon.\n';
    const rendered = renderOpenClaw(generateEnvelope({ ...staffInput, staffWorkspace: { ...staffWorkspace,
      templates: { ...staffWorkspace.templates, 'AGENTS.md': staffWorkspace.templates['AGENTS.md'] + fixtureCanon } } }));
    expect(rendered.files.find(file => file.relativePath === 'openclaw/AGENTS.md')!.content).toContain(fixtureCanon);
    expect(rendered.files.some(file => /canon|artifact-os-current/.test(file.relativePath))).toBe(false);
  });
});
