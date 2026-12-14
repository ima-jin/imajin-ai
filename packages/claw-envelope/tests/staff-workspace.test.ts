import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  assertNoTemplateTokens, generateEnvelope, renderNanoClaw, renderOpenClaw, STAFF_WORKSPACE_FILES,
  WORKSPACE_MANIFEST, parseWorkspaceManifest, MAX_MANIFEST_BYTES, MAX_WORKSPACE_FILE_BYTES,
} from '../src';
import { staffInput, staffWorkspace, manifestWorkspace } from './fixtures/staff-workspace';

describe('source-neutral staff workspace', () => {
  it.each(['did:imajin:person', 'did:imajin:organization'])('bundles BOX, nested skills and support with substituted effective owner %s', ownerDid => {
    const tree = renderOpenClaw(generateEnvelope({ ...staffInput, ownerDid, staffWorkspace: manifestWorkspace }));
    const files = new Map(tree.files.map(file => [file.relativePath, file.content]));
    expect(files.size).toBe(tree.files.length);
    expect(JSON.parse(files.get(`openclaw/${WORKSPACE_MANIFEST}`)!)).toEqual(manifestWorkspace.manifest);
    for (const name of ['BOX.md', 'skills/imajin/SKILL.md', 'skills/imajin/support/example.json']) {
      const content = files.get(`openclaw/${name}`)!;
      expect(content).toContain('Fixture Jin');
      expect(content).toContain(ownerDid);
      expect(content).toContain(staffInput.agentDid);
      expect(content).not.toContain('{{');
    }
  });

  it('uses the manifest as the file list, not the legacy eight', () => {
    const workspace = { ...manifestWorkspace, manifest: { version: 1 as const,
      files: [{ path: 'BOX.md', ownership: 'template' as const }] } };
    const tree = renderOpenClaw(generateEnvelope({ ...staffInput, staffWorkspace: workspace }));
    expect(tree.files.some(file => file.relativePath === 'openclaw/BOX.md')).toBe(true);
    expect(tree.files.some(file => file.relativePath === 'openclaw/SOUL.md')).toBe(false);
    expect(tree.files.some(file => file.content === undefined)).toBe(false);
  });

  it('renders safe filenames that shadow object prototype properties', () => {
    const workspace = { ...manifestWorkspace,
      templates: { ['__proto__']: '{{NAME}}' },
      manifest: { version: 1 as const, files: [{ path: '__proto__', ownership: 'template' as const }] } };
    const tree = renderOpenClaw(generateEnvelope({ ...staffInput, staffWorkspace: workspace }));
    expect(tree.files.find(file => file.relativePath === 'openclaw/__proto__')?.content).toBe('Fixture Jin');
  });

  it.each(['{{TELEGRAM}}', '{{MISSING}}', ''])('validates new manifest file contents %s', content => {
    expect(() => generateEnvelope({ ...staffInput, staffWorkspace: { ...manifestWorkspace,
      templates: { ...manifestWorkspace.templates, 'BOX.md': content } } })).toThrow();
  });

  it('caps template file and aggregate byte sizes', () => {
    expect(() => generateEnvelope({ ...staffInput, staffWorkspace: { ...manifestWorkspace,
      templates: { ...manifestWorkspace.templates, 'BOX.md': 'é'.repeat(MAX_WORKSPACE_FILE_BYTES / 2 + 1) } } })).toThrow('oversized');
    const templates = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`file${index}.md`, 'a'.repeat(MAX_WORKSPACE_FILE_BYTES)]));
    expect(() => generateEnvelope({ ...staffInput, staffWorkspace: { ...staffWorkspace, templates,
      manifest: { version: 1, files: Object.keys(templates).map(path => ({ path, ownership: 'template' })) } } })).toThrow('oversized');
  });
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

describe('workspace manifest validation', () => {
  it('keeps the documented manifest example valid with explicit ownership', () => {
    const docs = readFileSync(new URL('../../../deploy/openclaw/README.md', import.meta.url), 'utf8');
    const section = docs.split('### Template manifest and ownership')[1];
    const example = section.split('```json\n')[1].split('```')[0];
    const manifest = parseWorkspaceManifest(example);
    expect(manifest.files).toContainEqual({ path: 'BOX.md', ownership: 'template' });
    expect(manifest.files).toContainEqual({ path: 'USER.md', ownership: 'staff' });
    expect(manifest.files).toContainEqual({ path: 'skills/imajin/SKILL.md', ownership: 'template' });
  });
  it.each([
    '/etc/passwd', '../outside.md', 'skills/../../outside.md', 'skills/../outside.md',
    'C:/outside.md', '\\\\server\\file', 'skills\\outside.md', 'skills//SKILL.md',
    'skills/./SKILL.md', '', 'skills/', 'skills/%2e%2e/file', '.git/config', 'a'.repeat(257),
    WORKSPACE_MANIFEST, 'WORKSPACE-RECEIPT.json', 'openclaw.json', 'openclaw.json/child',
    'SETUP.md', 'control-proxy.json', 'Caddyfile', '.imajin-first-run-complete',
  ])('rejects unsafe/reserved path %s', path => {
    expect(() => parseWorkspaceManifest(JSON.stringify({ version: 1, files: [{ path, ownership: 'template' }] }))).toThrow('path');
  });

  it.each([
    null, {}, { version: 2, files: [] }, { version: 1, files: [] },
    { version: 1, files: 'BOX.md' },
    { version: 1, files: [null] },
    { version: 1, files: [{ path: 'BOX.md' }] },
    { version: 1, files: [{ path: 'BOX.md', ownership: 'other' }] },
    { version: 1, files: [{ path: 42, ownership: 'template' }] },
    { version: 1, files: Array.from({ length: 257 }, (_, i) => ({ path: `${i}.md`, ownership: 'staff' })) },
    { version: 1, files: [{ path: 'BOX.md', ownership: 'staff' }, { path: 'box.md', ownership: 'template' }] },
    { version: 1, files: [{ path: 'skills', ownership: 'staff' }, { path: 'skills/a/SKILL.md', ownership: 'template' }] },
  ])('rejects malformed, duplicate and conflicting manifests %#', value => {
    expect(() => parseWorkspaceManifest(JSON.stringify(value))).toThrow();
  });

  it('rejects invalid JSON and oversized manifests', () => {
    expect(() => parseWorkspaceManifest('{')).toThrow();
    expect(() => parseWorkspaceManifest(' '.repeat(MAX_MANIFEST_BYTES + 1))).toThrow('oversized');
  });
});
