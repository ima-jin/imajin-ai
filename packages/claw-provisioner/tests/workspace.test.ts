import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateEnvelope, PRINCIPAL_SECTION, renderOpenClaw, WORKSPACE_MANIFEST, type RenderedTree } from '@imajin/claw-envelope';
import { applyWorkspace } from '../src/workspace';
import { staffInput, manifestWorkspace } from '../../claw-envelope/tests/fixtures/staff-workspace';

const tree = () => renderOpenClaw(generateEnvelope(staffInput));
const directory = () => mkdtempSync(join(tmpdir(), 'staff-apply-'));

describe('workspace apply', () => {
  const manifestTree = () => renderOpenClaw(generateEnvelope({ ...staffInput, staffWorkspace: manifestWorkspace }));

  it('installs nested template content and preserves all staff-owned bytes on repeat apply', () => {
    const dir = directory();
    const first = manifestTree();
    applyWorkspace(dir, first);
    for (const name of ['BOX.md', 'skills/imajin/SKILL.md', 'skills/imajin/support/example.json', WORKSPACE_MANIFEST]) {
      expect(existsSync(join(dir, name))).toBe(true);
    }
    const staffFiles = ['USER.md', 'MEMORY.md', 'skills/personal/SKILL.md', 'memory/today.md', 'skills/custom/SKILL.md'];
    mkdirSync(join(dir, 'skills/custom'), { recursive: true });
    staffFiles.forEach(name => writeFileSync(join(dir, name), Buffer.from(`Staff bytes: ${name}\r\n\0no trailing newline`)));
    const before = staffFiles.map(name => readFileSync(join(dir, name)));
    const next = manifestTree();
    next.files = next.files.map(file => file.relativePath.startsWith('openclaw/skills/')
      || file.relativePath === 'openclaw/BOX.md' || file.relativePath === 'openclaw/USER.md'
      ? { ...file, content: `Updated ${file.relativePath}\n` } : file);
    applyWorkspace(dir, next, { dryRun: true });
    expect(readFileSync(join(dir, 'BOX.md'), 'utf8')).not.toContain('Updated');
    applyWorkspace(dir, next);
    expect(readFileSync(join(dir, 'BOX.md'), 'utf8')).toBe('Updated openclaw/BOX.md\n');
    expect(readFileSync(join(dir, 'skills/imajin/SKILL.md'), 'utf8')).toBe('Updated openclaw/skills/imajin/SKILL.md\n');
    staffFiles.forEach((name, index) => expect(readFileSync(join(dir, name))).toEqual(before[index]));
    expect(existsSync(join(dir, 'openclaw.json'))).toBe(false);
  });

  it('uses ownership flags, not filename heuristics', () => {
    const dir = directory();
    const workspace = { ...manifestWorkspace, manifest: { version: 1 as const, files: [
      { path: 'BOX.md', ownership: 'staff' as const },
      { path: 'MEMORY.md', ownership: 'template' as const },
      { path: 'BOOTSTRAP.md', ownership: 'staff' as const },
    ] } };
    const rendered = renderOpenClaw(generateEnvelope({ ...staffInput, staffWorkspace: workspace }));
    applyWorkspace(dir, rendered);
    writeFileSync(join(dir, 'BOX.md'), 'staff box');
    writeFileSync(join(dir, 'MEMORY.md'), 'old template memory');
    writeFileSync(join(dir, 'BOOTSTRAP.md'), 'staff bootstrap');
    applyWorkspace(dir, rendered, { firstRunAnswered: true });
    expect(readFileSync(join(dir, 'BOX.md'), 'utf8')).toBe('staff box');
    expect(readFileSync(join(dir, 'BOOTSTRAP.md'), 'utf8')).toBe('staff bootstrap');
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toBe('# Continuity for Fixture Jin\n');
  });

  it('preserves files removed from a newer manifest and unlisted incoming staff files', () => {
    const dir = directory();
    applyWorkspace(dir, manifestTree());
    const minimal = renderOpenClaw(generateEnvelope({ ...staffInput, staffWorkspace: { ...manifestWorkspace,
      manifest: { version: 1, files: [{ path: 'BOX.md', ownership: 'template' }] } } }));
    minimal.files = [...minimal.files, { relativePath: 'openclaw/skills/imajin/SKILL.md', content: 'new unlisted' }];
    const before = readFileSync(join(dir, 'skills/imajin/SKILL.md'));
    applyWorkspace(dir, minimal);
    expect(readFileSync(join(dir, 'skills/imajin/SKILL.md'))).toEqual(before);
  });

  it.each(['/outside.md', '../outside.md', 'skills/../outside.md', 'openclaw.json'])('rejects unsafe manifest entry %s before any write', path => {
    const dir = directory();
    const rendered = manifestTree();
    rendered.files = rendered.files.map(file => file.relativePath === `openclaw/${WORKSPACE_MANIFEST}`
      ? { ...file, content: JSON.stringify({ version: 1, files: [{ path, ownership: 'template' }] }) } : file);
    expect(() => applyWorkspace(dir, rendered)).toThrow('path');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses nested skill symlinks and duplicate manifests before any write', () => {
    const dir = directory();
    symlinkSync(directory(), join(dir, 'skills'));
    expect(() => applyWorkspace(dir, manifestTree())).toThrow('symbolic links');
    expect(existsSync(join(dir, 'BOX.md'))).toBe(false);
    const duplicate: RenderedTree = manifestTree();
    duplicate.files = [...duplicate.files, duplicate.files.find(file => file.relativePath === `openclaw/${WORKSPACE_MANIFEST}`)!];
    expect(() => applyWorkspace(directory(), duplicate)).toThrow('Duplicate workspace manifest');
  });
  it('does not seed new files into an already staff-owned memory directory', () => {
    const dir = directory();
    mkdirSync(join(dir, 'memory'));
    writeFileSync(join(dir, 'memory/today.md'), 'Existing daily log\r\n');
    applyWorkspace(dir, tree());
    expect(readdirSync(join(dir, 'memory'))).toEqual(['today.md']);
    expect(readFileSync(join(dir, 'memory/today.md'), 'utf8')).toBe('Existing daily log\r\n');
    expect(existsSync(join(dir, 'memory/README.md'))).toBe(false);
    expect(existsSync(join(dir, 'memory/context'))).toBe(false);
  });
  it('creates continuity once and updates only template-owned content and generated grants', () => {
    const dir = directory();
    applyWorkspace(dir, tree());
    const human = '# Staff human\r\nPersonal notes. No trailing newline';
    writeFileSync(join(dir, 'USER.md'), human + PRINCIPAL_SECTION + '\nold generated grants');
    writeFileSync(join(dir, 'MEMORY.md'), 'Real continuity\r\n');
    writeFileSync(join(dir, 'memory/README.md'), 'Staff memory index\r\n');
    writeFileSync(join(dir, 'memory/context/README.md'), 'Staff context index');
    writeFileSync(join(dir, 'memory/today.md'), 'Daily log\n');
    const preserved = ['MEMORY.md', 'memory/README.md', 'memory/context/README.md', 'memory/today.md'];
    const before = preserved.map(name => readFileSync(join(dir, name)));
    const next = tree();
    next.files = next.files.map(file => file.relativePath === 'openclaw/SOUL.md' ? { ...file, content: 'Updated fixture voice\n' } : file);
    applyWorkspace(dir, next);
    expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe('Updated fixture voice\n');
    const user = readFileSync(join(dir, 'USER.md'), 'utf8');
    expect(user.slice(0, user.indexOf(PRINCIPAL_SECTION))).toBe(human);
    expect(user).toContain('grant_fixture_live');
    expect(user).not.toContain('old generated grants');
    preserved.forEach((name, index) => expect(readFileSync(join(dir, name))).toEqual(before[index]));
    expect(existsSync(join(dir, 'openclaw.json'))).toBe(false);
    const once = readFileSync(join(dir, 'USER.md'));
    applyWorkspace(dir, next);
    expect(readFileSync(join(dir, 'USER.md'))).toEqual(once);
  });

  it('preserves an entire legacy human USER without a generated section', () => {
    const dir = directory();
    const human = '# Human\r\nLegacy staff notes';
    writeFileSync(join(dir, 'USER.md'), human);
    applyWorkspace(dir, tree());
    const user = readFileSync(join(dir, 'USER.md'), 'utf8');
    expect(user.slice(0, user.indexOf(PRINCIPAL_SECTION))).toBe(human);
  });

  it('removes bootstrap on explicit completion and never restores it on subsequent applies', () => {
    const dir = directory();
    applyWorkspace(dir, tree());
    expect(existsSync(join(dir, 'BOOTSTRAP.md'))).toBe(true);
    applyWorkspace(dir, tree(), { firstRunAnswered: true, dryRun: true });
    expect(existsSync(join(dir, 'BOOTSTRAP.md'))).toBe(true);
    expect(existsSync(join(dir, '.imajin-first-run-complete'))).toBe(false);
    applyWorkspace(dir, tree(), { firstRunAnswered: true });
    applyWorkspace(dir, tree());
    expect(existsSync(join(dir, 'BOOTSTRAP.md'))).toBe(false);
    expect(existsSync(join(dir, '.imajin-first-run-complete'))).toBe(true);
  });

  it('honors bootstrap removal by the agent first-run flow', () => {
    const dir = directory();
    applyWorkspace(dir, tree());
    unlinkSync(join(dir, 'BOOTSTRAP.md'));
    applyWorkspace(dir, tree());
    expect(existsSync(join(dir, 'BOOTSTRAP.md'))).toBe(false);
  });

  it('dry run has no filesystem effects', () => {
    const dir = join(directory(), 'not-created');
    expect(applyWorkspace(dir, tree(), { dryRun: true }).length).toBeGreaterThan(0);
    expect(existsSync(dir)).toBe(false);
  });

  it.each(['memory/../escape.md', 'memory//note.md', 'memory/evil\\name.md'])('rejects invalid path %s before any writes', name => {
    const dir = directory();
    const rendered = tree();
    rendered.files = [...rendered.files, { relativePath: `openclaw/${name}`, content: 'bad' }];
    expect(() => applyWorkspace(dir, rendered)).toThrow('Invalid workspace file path');
    expect(existsSync(join(dir, 'SOUL.md'))).toBe(false);
  });

  it('refuses symlink files, directories and roots', () => {
    const external = directory();
    for (const name of ['SOUL.md', 'memory']) {
      const dir = directory();
      symlinkSync(external, join(dir, name));
      expect(() => applyWorkspace(dir, tree())).toThrow('symbolic links');
    }
    const parent = directory();
    symlinkSync(external, join(parent, 'linked'));
    expect(() => applyWorkspace(join(parent, 'linked'), tree())).toThrow('symbolic links');
  });

  it('rejects non-OpenClaw trees, unresolved tokens and malformed USER updates before writes', () => {
    const dir = directory();
    expect(() => applyWorkspace(dir, { ...tree(), harness: 'nanoclaw' })).toThrow('requires OpenClaw');
    const rendered = tree();
    rendered.files = [...rendered.files, { relativePath: 'openclaw/HEARTBEAT.md', content: '{{BAD}}' }];
    expect(() => applyWorkspace(dir, rendered)).toThrow('Unresolved');
    expect(existsSync(join(dir, 'SOUL.md'))).toBe(false);
    mkdirSync(join(dir, 'memory'), { recursive: true });
    writeFileSync(join(dir, 'USER.md'), 'Human');
    expect(() => applyWorkspace(dir, { ...tree(), files: [{ relativePath: 'openclaw/USER.md', content: 'No section' }] })).toThrow('no generated principal');
  });
});
