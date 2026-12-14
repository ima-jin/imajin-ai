import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateEnvelope, PRINCIPAL_SECTION, renderOpenClaw } from '@imajin/claw-envelope';
import { applyWorkspace } from '../src/workspace';
import { staffInput } from '../../claw-envelope/tests/fixtures/staff-workspace';

const tree = () => renderOpenClaw(generateEnvelope(staffInput));
const directory = () => mkdtempSync(join(tmpdir(), 'staff-apply-'));

describe('workspace apply', () => {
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
