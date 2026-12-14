import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateEnvelope, renderOpenClaw, STAFF_WORKSPACE_FILES, WORKSPACE_MANIFEST } from '@imajin/claw-envelope';
import { staffConfig, staffInput, staffWorkspace, manifestWorkspace } from '../../../../../../packages/claw-envelope/tests/fixtures/staff-workspace';

const { credential, transport } = vi.hoisted(() => ({ credential: vi.fn(), transport: vi.fn() }));
vi.mock('@/src/lib/github/corpus-credential', () => ({ resolveCorpusGitHubCredential: credential }));
vi.mock('@/src/lib/github/api-http', () => ({ fetchGithubApi: transport }));
import { resolveStaffWorkspace } from '../staff-template-source';

function fileResponse(path: string, patch: Record<string, unknown> = {}) {
  if (path.endsWith(WORKSPACE_MANIFEST) && !Object.keys(patch).length) return new Response(null, { status: 404 });
  const name = path.split('/').at(-1)! as keyof typeof staffWorkspace.templates;
  const content = staffWorkspace.templates[name] ?? 'fixture';
  return Response.json({ type: 'file', path, size: Buffer.byteLength(content), encoding: 'base64',
    content: Buffer.from(content).toString('base64'), ...patch });
}

beforeEach(() => {
  vi.clearAllMocks();
  credential.mockResolvedValue(randomUUID());
  transport.mockImplementation(async (_request, target) => {
    if (target.path.includes('/git/trees/')) return Response.json({ tree: [
      { path: 'templates', type: 'tree', mode: '040000', sha: 'b'.repeat(40) },
      { path: 'staff-jin', type: 'tree', mode: '040000', sha: 'c'.repeat(40) },
      ...[WORKSPACE_MANIFEST, ...STAFF_WORKSPACE_FILES].map(path => ({ path, type: 'blob', mode: '100644', sha: 'd'.repeat(40) })),
    ] });
    return fileResponse(target.path.split('?')[0].split('/contents/')[1]);
  });
});

describe('pinned staff template source', () => {
  it.each(['did:imajin:human', 'did:imajin:org'])('uses only effective owner %s and its explicit live connector at the same pin', async ownerDid => {
    const workspace = await resolveStaffWorkspace(ownerDid, 'Provision name', staffConfig);
    expect(workspace.templates).toEqual(staffWorkspace.templates);
    expect(workspace.name).toBe('Provision name');
    expect(transport).toHaveBeenCalledTimes(12);
    expect(credential).toHaveBeenCalledTimes(9);
    const contents = transport.mock.calls.filter(([, target]) => target.path.includes('/contents/'));
    for (const [index, name] of [WORKSPACE_MANIFEST, ...STAFF_WORKSPACE_FILES].entries()) {
      expect(credential).toHaveBeenNthCalledWith(index + 1, ownerDid, 'github:fixture-org/staff-policy', 'github:work');
      const [request, target] = contents[index];
      expect(request.method).toBe('GET');
      expect(target.path).toBe(`/repos/fixture-org/staff-policy/contents/templates/staff-jin/${name}?ref=${'a'.repeat(40)}`);
    }
    const rendered = renderOpenClaw(generateEnvelope({ ...staffInput, ownerDid, staffWorkspace: workspace }));
    const receipt = JSON.parse(rendered.files.find(file => file.relativePath === 'openclaw/WORKSPACE-RECEIPT.json')!.content);
    expect(receipt).toEqual({ version: 1, source: staffConfig.source, ownerDid, agentDid: staffInput.agentDid });
    expect(rendered.files.some(file => file.relativePath.includes('artifact-os-current'))).toBe(false);
  });

  it('does not cache credentials or policy across renders', async () => {
    await resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig);
    credential.mockRejectedValueOnce(new Error('Connector revoked'));
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig)).rejects.toThrow('Connector revoked');
    expect(transport).toHaveBeenCalledTimes(12);
  });

  it('fails closed on missing connector access without trying a node or personal credential', async () => {
    credential.mockRejectedValue(new Error('No active OAuth credential'));
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig)).rejects.toThrow('No active OAuth');
    expect(credential).toHaveBeenCalledTimes(1);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 502])('reports missing private repository access on upstream %s', async status => {
    transport.mockResolvedValue(new Response(null, { status }));
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig)).rejects.toThrow('owner GitHub connector needs repository read access');
  });

  it.each([
    ['templates', 'blob', '120000', 'b'.repeat(40)],
    ['staff-jin', 'commit', '160000', 'c'.repeat(40)],
    ['AGENTS.md', 'blob', '120000', 'd'.repeat(40)],
    [WORKSPACE_MANIFEST, 'blob', '120000', 'd'.repeat(40)],
    ['AGENTS.md', 'blob', '100644', 'not-a-sha'],
  ])('rejects symlink/gitlink or malformed tree entry %s without following it', async (path, type, mode, sha) => {
    transport.mockImplementation(async (_request, target) => {
      if (target.path.includes('/contents/')) return new Response(null, { status: 404 });
      const entries = new Map([
        ['templates', { path: 'templates', type: 'tree', mode: '040000', sha: 'b'.repeat(40) }],
        ['staff-jin', { path: 'staff-jin', type: 'tree', mode: '040000', sha: 'c'.repeat(40) }],
        ['AGENTS.md', { path: 'AGENTS.md', type: 'blob', mode: '100644', sha: 'd'.repeat(40) }],
      ]);
      entries.set(path, { path, type, mode, sha });
      return Response.json({ tree: [...entries.values()] });
    });
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig)).rejects.toThrow('Invalid pinned staff template file');
    const contents = transport.mock.calls.filter(([, target]) => target.path.includes('/contents/'));
    expect(contents).toHaveLength(0);
  });

  it.each([{ truncated: true, tree: [] }, { tree: null }])('rejects incomplete pinned trees %j', async data => {
    transport.mockResolvedValue(Response.json(data));
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig)).rejects.toThrow('Invalid pinned staff template tree');
  });

  it.each(['did:imajin:human', 'did:imajin:org'])('reads manifest then nested files serially with owner %s at the pin', async ownerDid => {
    let active = false;
    const read = vi.fn(async (owner, config, path) => {
      expect(active).toBe(false);
      active = true;
      await Promise.resolve();
      expect(owner).toBe(ownerDid);
      expect(config.source.commit).toBe(staffConfig.source.commit);
      const name = path.slice(`${staffConfig.source.path}/`.length);
      const content = name === WORKSPACE_MANIFEST ? JSON.stringify(manifestWorkspace.manifest) : manifestWorkspace.templates[name];
      active = false;
      return fileResponse(path, { content: Buffer.from(content).toString('base64'), size: Buffer.byteLength(content) });
    });
    const workspace = await resolveStaffWorkspace(ownerDid, 'Fixture Jin', staffConfig, read);
    expect(workspace.manifest).toEqual(manifestWorkspace.manifest);
    expect(workspace.templates).toEqual(manifestWorkspace.templates);
    expect(read.mock.calls.map(call => call[2])).toEqual([
      WORKSPACE_MANIFEST, ...manifestWorkspace.manifest!.files.map(file => file.path),
    ].map(path => `${staffConfig.source.path}/${path}`));
    const tree = renderOpenClaw(generateEnvelope({ ...staffInput, ownerDid, staffWorkspace: workspace }));
    for (const name of ['BOX.md', 'skills/imajin/SKILL.md', 'skills/imajin/support/example.json']) {
      expect(tree.files.find(file => file.relativePath === `openclaw/${name}`)?.content).toContain(ownerDid);
    }
  });

  it.each(['/etc/passwd', '../outside.md', 'skills/../outside.md'])('rejects manifest path %s before fetching entries', async path => {
    const content = JSON.stringify({ version: 1, files: [{ path, ownership: 'template' }] });
    const read = vi.fn(async () => fileResponse(`templates/staff-jin/${WORKSPACE_MANIFEST}`, {
      content: Buffer.from(content).toString('base64'), size: Buffer.byteLength(content),
    }));
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig, read)).rejects.toThrow('path');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not fall back on malformed or oversized manifest content', async () => {
    for (const content of ['{', ' '.repeat(65537)]) {
      const read = vi.fn(async () => fileResponse(`templates/staff-jin/${WORKSPACE_MANIFEST}`, {
        content: Buffer.from(content).toString('base64'), size: Buffer.byteLength(content),
      }));
      await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig, read)).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(1);
    }
  });

  it.each([WORKSPACE_MANIFEST, 'AGENTS.md'])('rejects invalid UTF-8 in %s', async name => {
    const read = vi.fn(async (_owner, _config, path) => {
      if (!path.endsWith(name)) return new Response(null, { status: 404 });
      return fileResponse(path, { content: Buffer.from([0xff]).toString('base64'), size: 1 });
    });
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig, read)).rejects.toThrow();
  });

  it('caps aggregate source size before rendering', async () => {
    const manifest = { version: 1, files: Array.from({ length: 17 }, (_, i) => ({ path: `${i}.md`, ownership: 'template' })) };
    const read = vi.fn(async (_owner, _config, path) => {
      const content = path.endsWith(WORKSPACE_MANIFEST) ? JSON.stringify(manifest) : 'x'.repeat(262144);
      return fileResponse(path, { content: Buffer.from(content).toString('base64'), size: Buffer.byteLength(content) });
    });
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig, read)).rejects.toThrow('oversized');
  });

  it.each([
    { type: 'symlink' }, { path: 'other/USER.md' }, { encoding: 'utf8' },
    { size: 0 }, { size: 262145 }, { size: null }, { content: null },
    { content: 'x'.repeat(360001) },
    { size: 1, content: Buffer.from('longer than one byte').toString('base64') },
  ])('rejects unsafe or oversized file metadata %j', async patch => {
    const read = vi.fn(async (_owner, _config, path) => path.endsWith(WORKSPACE_MANIFEST)
      ? new Response(null, { status: 404 }) : fileResponse(path, patch));
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig, read)).rejects.toThrow('Invalid pinned staff template file');
  });
});
