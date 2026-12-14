import { describe, expect, it } from 'vitest';
import { assertNoTemplateTokens, generateEnvelope, renderNanoClaw, renderOpenClaw, STAFF_WORKSPACE_FILES } from '../src';
import { staffInput, staffWorkspace } from './fixtures/staff-workspace';

describe('source-neutral staff workspace', () => {
  it.each(['did:imajin:person', 'did:imajin:organization'])('renders supplied content and effective owner %s without rewriting policy', ownerDid => {
    const tree = renderOpenClaw(generateEnvelope({ ...staffInput, ownerDid }));
    const files = new Map(tree.files.map(file => [file.relativePath, file.content]));
    for (const name of STAFF_WORKSPACE_FILES) expect(files.has(`openclaw/${name}`)).toBe(true);
    expect(files.get('openclaw/AGENTS.md')).toBe(`# Fixture Jin\nFixture policy line — unchanged.\n${ownerDid} / ${staffInput.agentDid}\n`);
    expect(files.get('openclaw/README.md')).toContain('Fixture Jin / Fixture role / America/Toronto');
    expect(files.get('openclaw/IDENTITY.md')).toContain('Role: Fixture role');
    expect(files.get('openclaw/SOUL.md')).toContain('Fixture voice line — unchanged.');
    const user = files.get('openclaw/USER.md')!;
    expect(user).toContain(staffWorkspace.templates['USER.md']);
    expect(user).toContain('## Principal & grants');
    expect(user).toContain('grant_fixture_live');
    expect(user).not.toContain('filled in after issuance');
    for (const file of tree.files) {
      expect(file.content).not.toMatch(/\{\{[\s\S]*?\}\}/);
      expect(file.content).not.toMatch(/telegram|Artifact OS is canon/i);
    }
  });

  it('represents no live grants honestly instead of projecting requested scopes', () => {
    const envelope = generateEnvelope({ ...staffInput, delegationGrants: [] });
    expect(envelope.workspace['USER.md']).toContain('No live delegated capabilities');
    expect(envelope.workspace['USER.md']).not.toContain('messages:read');
  });

  it('omits bootstrap when first run was answered', () => {
    const envelope = generateEnvelope({ ...staffInput, staffWorkspace: { ...staffWorkspace, firstRunAnswered: true } });
    expect(renderOpenClaw(envelope).files.some(file => file.relativePath.endsWith('BOOTSTRAP.md'))).toBe(false);
  });

  it.each(['{{UNKNOWN}}', '{{ unknown }}', '{{NAME}} {{OTHER}}', '{{\nUNKNOWN\n}}'])('rejects surviving token %s', token => {
    expect(() => generateEnvelope({ ...staffInput, staffWorkspace: { ...staffWorkspace,
      templates: { ...staffWorkspace.templates, 'SOUL.md': token } } })).toThrow('Unresolved workspace template token');
  });

  it.each(['name', 'role', 'timezone'] as const)('rejects empty or token-bearing %s', key => {
    for (const value of ['', '  ', '{{NAME}}']) {
      expect(() => generateEnvelope({ ...staffInput, staffWorkspace: { ...staffWorkspace, [key]: value } })).toThrow();
    }
  });

  it('rejects invalid timezone, incomplete templates, Telegram and a generated USER template', () => {
    expect(() => generateEnvelope({ ...staffInput, staffWorkspace: { ...staffWorkspace, timezone: 'Not/AZone' } })).toThrow('timezone');
    for (const [name, value, message] of [
      ['IDENTITY.md', '', 'incomplete'],
      ['README.md', '{{TELEGRAM}}', 'Telegram'],
      ['USER.md', '\n<!-- imajin:principal-and-grants -->', 'human section'],
    ]) {
      expect(() => generateEnvelope({ ...staffInput, staffWorkspace: { ...staffWorkspace,
        templates: { ...staffWorkspace.templates, [name]: value } } })).toThrow(message);
    }
  });

  it('checks final renderer output including config and optional context', () => {
    const envelope = generateEnvelope(staffInput);
    expect(() => renderOpenClaw(envelope, { contextBundle: { 'note.md': '{{leftover}}' } })).toThrow('Unresolved');
    expect(() => renderOpenClaw(envelope, { kernelBaseUrl: '{{URL}}' })).toThrow('Unresolved');
    expect(() => renderNanoClaw(envelope, { inferProxyHost: '{{HOST}}' })).toThrow('Unresolved');
    expect(() => generateEnvelope({ ...staffInput, staffWorkspace: undefined,
      intent: { ...staffInput.intent, purpose: '{{PURPOSE}}' } })).toThrow('Unresolved');
    expect(() => assertNoTemplateTokens('No tokens')).not.toThrow();
  });
});
