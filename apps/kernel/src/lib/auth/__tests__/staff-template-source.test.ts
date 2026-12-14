import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateEnvelope, renderOpenClaw, STAFF_WORKSPACE_FILES } from '@imajin/claw-envelope';
import { staffConfig, staffInput, staffWorkspace } from '../../../../../../packages/claw-envelope/tests/fixtures/staff-workspace';

const { credential, transport } = vi.hoisted(() => ({ credential: vi.fn(), transport: vi.fn() }));
vi.mock('@/src/lib/github/corpus-credential', () => ({ resolveCorpusGitHubCredential: credential }));
vi.mock('@/src/lib/github/api-http', () => ({ fetchGithubApi: transport }));
import { resolveStaffWorkspace } from '../staff-template-source';

function fileResponse(path: string, patch: Record<string, unknown> = {}) {
  const name = path.split('/').at(-1)! as keyof typeof staffWorkspace.templates;
  const content = staffWorkspace.templates[name];
  return Response.json({ type: 'file', path, size: Buffer.byteLength(content), encoding: 'base64',
    content: Buffer.from(content).toString('base64'), ...patch });
}

beforeEach(() => {
  vi.clearAllMocks();
  credential.mockResolvedValue(randomUUID());
  transport.mockImplementation(async (_request, target) => fileResponse(target.path.split('?')[0].split('/contents/')[1]));
});

describe('pinned staff template source', () => {
  it.each(['did:imajin:human', 'did:imajin:org'])('uses only effective owner %s and its explicit live connector at the same pin', async ownerDid => {
    const workspace = await resolveStaffWorkspace(ownerDid, 'Provision name', staffConfig);
    expect(workspace.templates).toEqual(staffWorkspace.templates);
    expect(workspace.name).toBe('Provision name');
    expect(transport).toHaveBeenCalledTimes(8);
    expect(credential).toHaveBeenCalledTimes(8);
    for (let index = 0; index < STAFF_WORKSPACE_FILES.length; index++) {
      expect(credential).toHaveBeenNthCalledWith(index + 1, ownerDid, 'github:fixture-org/staff-policy', 'github:work');
      const [request, target] = transport.mock.calls[index];
      expect(request.method).toBe('GET');
      expect(target.path).toBe(`/repos/fixture-org/staff-policy/contents/templates/staff-jin/${STAFF_WORKSPACE_FILES[index]}?ref=${'a'.repeat(40)}`);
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
    expect(transport).toHaveBeenCalledTimes(8);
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
    { type: 'symlink' }, { path: 'other/USER.md' }, { encoding: 'utf8' },
    { size: 0 }, { size: 262145 }, { size: null }, { content: null },
    { content: 'x'.repeat(360001) },
  ])('rejects unsafe or oversized file metadata %j', async patch => {
    transport.mockResolvedValue(fileResponse('templates/staff-jin/AGENTS.md', patch));
    await expect(resolveStaffWorkspace(staffInput.ownerDid, 'Name', staffConfig)).rejects.toThrow('Invalid pinned staff template file');
  });
});
