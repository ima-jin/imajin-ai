import { beforeEach, expect, it, vi } from 'vitest';
const { approved, read } = vi.hoisted(() => ({ approved: vi.fn(), read: vi.fn() }));
vi.mock('../passthrough-release', () => ({ approvedPassthroughRelease: approved }));
vi.mock('node:fs/promises', () => ({ readFile: read }));
import { addPassthroughBundle } from '../passthrough-bundle';

beforeEach(() => {
  vi.resetAllMocks();
  approved.mockResolvedValue({ release: { sha: 'a'.repeat(40), sha256: 'b'.repeat(64) } });
  read.mockImplementation(async path => `asset ${path}`);
});
it('includes installer, updater, exact approved pin and accurate MCP activation requirements', async () => {
  const result = await addPassthroughBundle({
    harness: 'openclaw', files: [{ relativePath: 'openclaw/SETUP.md', content: 'Original setup' }], manualSteps: [],
  });
  expect(result.files.map(file => file.relativePath)).toEqual([
    'openclaw/SETUP.md', 'passthrough/install.mjs', 'passthrough/update.mjs', 'passthrough/release.json',
  ]);
  expect(JSON.parse(result.files.at(-1)!.content).sha).toBe('a'.repeat(40));
  const setup = result.files[0].content;
  expect(setup).toContain('Original setup');
  expect(setup).toContain("The bundle's passthrough/ directory must be root-owned");
  expect(setup).toContain('not writable by non-root users');
  expect(setup).toContain('all parent directories must');
  expect(setup).toContain('authMode=agent');
  expect(setup).toContain('model discovery returns models');
  expect(setup).toContain('mcp.servers.imajin declaration is disabled deliberately');
  expect(setup).toContain('ima-jin/openclaw-imajin-plugin#221');
  expect(setup).toContain('inference-only self-app grant cannot authenticate MCP');
  expect(setup).toContain('consent-bound agent assignment');
  expect(JSON.stringify(result)).not.toContain('waiting on');
  expect(result.manualSteps).toContainEqual(expect.stringContaining('Keep the rendered MCP server disabled'));
  expect(setup).not.toContain('kernel MCP server is registered');
});
it('fails closed when production authority is unavailable', async () => {
  approved.mockRejectedValue(new Error('unavailable'));
  await expect(addPassthroughBundle({ harness: 'openclaw', files: [], manualSteps: [] })).rejects.toThrow('unavailable');
  expect(read).not.toHaveBeenCalled();
});
