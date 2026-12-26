/**
 * Tests for the operator-executed provisioner runner (#1933).
 *
 * The dry-run tests are the load-bearing ones for this package: nothing in
 * CI should ever shell out to `docker` or write real files, so every
 * assertion about "no side effect happened" matters as much as the
 * happy-path assertions about what a real run *would* do.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProvision, type ProvisionRecord } from '../src/runner';
import * as publicApi from '../src/index';
import { generateEnvelope, renderOpenClaw } from '@imajin/claw-envelope';
import { staffConfig, staffInput, manifestWorkspace } from '../../claw-envelope/tests/fixtures/staff-workspace';

function makeProvision(overrides: Partial<ProvisionRecord> = {}): ProvisionRecord {
  return {
    id: 'prov_1',
    servingDid: 'did:imajin:ryan',
    agentDid: 'did:imajin:agent-x',
    handle: 'travel-agent-abc123',
    harness: 'nanoclaw',
    placement: 'hosted',
    model: { provider: 'anthropic:claude', via: 'kernel-passthrough' },
    scopes: ['messages:write'],
    status: 'awaiting_boot',
    ...overrides,
  };
}

function fakeFetch(provision: ProvisionRecord) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/callback')) {
      return { ok: true, status: 200, json: async () => ({ provision: { ...provision, status: 'booted' } }) } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({ provision }) } as unknown as Response;
  });

  return { impl: impl as unknown as typeof fetch, calls };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'claw-provisioner-test-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('package barrel export (src/index.ts)', () => {
  it('re-exports runProvision', () => {
    expect(publicApi.runProvision).toBe(runProvision);
  });
});

describe('runProvision — dry-run safety', () => {
  it.each(['pending', 'suspended', 'revoked', 'declined'])('refuses %s bindings before any runtime side effect', async bindingStatus => {
    const { impl, calls } = fakeFetch(makeProvision({ bindingStatus }));
    const execCompose = vi.fn();
    await expect(runProvision({ kernelBaseUrl: 'https://kernel.test', provisionId: 'prov_1',
      operatorToken: 'unused', fetchImpl: impl, execCompose,
    })).rejects.toThrow('Employee binding is not accepted');
    expect(execCompose).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });
  it.each(['did:imajin:person', 'did:imajin:org'])('materializes the semantic config for effective owner %s without env credentials', async servingDid => {
    const memoryEmbeddings = { connector: 'openai', model: 'text-embedding-3-small' };
    const provision = makeProvision({ harness: 'openclaw', placement: 'local', servingDid,
      model: { provider: 'unchanged-chat-provider', via: 'kernel-passthrough', memoryEmbeddings } });
    const { impl, calls } = fakeFetch(provision);
    const outDir = makeTempDir();
    await runProvision({ kernelBaseUrl: 'https://kernel.test', provisionId: provision.id, operatorToken: 'unused',
      actingDid: servingDid, outDir, fetchImpl: impl });
    const document = JSON.parse(readFileSync(join(outDir, 'openclaw/openclaw.json'), 'utf8'));
    expect(document.plugins.entries.imajin.config.memoryEmbeddings.main).toEqual(memoryEmbeddings);
    expect(document.plugins.entries.imajin.config.agents.main.actAs).toBe(servingDid);
    expect(document.memory.search).toMatchObject({ provider: 'imajin-memory', model: memoryEmbeddings.model,
      remote: { baseUrl: 'http://127.0.0.1:8787/openai/v1', apiKey: 'imajin-local-proxy' } });
    expect(calls[0].init?.headers).toMatchObject({ 'x-acting-as': servingDid });
    expect(JSON.stringify(document)).not.toContain('Bearer ');
  });
  it('materializes the owner-box ingress through the OpenClaw install path only', async () => {
    const controlUi = { publicOrigin: 'https://box.example', appId: 'app_box', keypairPath: '/home/imajin/agent.json' };
    const { impl } = fakeFetch(makeProvision({ harness: 'openclaw', placement: 'local' }));
    const result = await runProvision({
      kernelBaseUrl: 'https://kernel.test', provisionId: 'prov_1', operatorToken: 'unused',
      controlUi, dryRun: true, fetchImpl: impl,
    });
    expect(result.filesWritten.some(path => path.endsWith('openclaw/control-proxy.json'))).toBe(true);
    expect(result.filesWritten.some(path => path.endsWith('openclaw/Caddyfile'))).toBe(true);
    const nanoclaw = fakeFetch(makeProvision());
    await expect(runProvision({
      kernelBaseUrl: 'https://kernel.test', provisionId: 'prov_1', operatorToken: 'unused',
      controlUi, dryRun: true, fetchImpl: nanoclaw.impl,
    })).rejects.toThrow('requires OpenClaw');
  });
  it('writes no files, runs no compose command, and sends no callback under --dry-run', async () => {
    const provision = makeProvision();
    const { impl, calls } = fakeFetch(provision);
    const execCompose = vi.fn();

    const result = await runProvision({
      kernelBaseUrl: 'https://kernel.test',
      provisionId: 'prov_1',
      operatorToken: 'owner-token',
      runnerToken: 'runner-secret',
      dryRun: true,
      fetchImpl: impl,
      execCompose,
    });

    expect(execCompose).not.toHaveBeenCalled();
    expect(result.composeRan).toBe(false);
    expect(result.callbackSent).toBe(false);
    expect(result.filesWritten.length).toBeGreaterThan(0);
    // Only the provision GET happened — no callback POST.
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/auth/api/agents/provision/prov_1');
  });

  it('reports the planned file paths under dry-run without touching the filesystem', async () => {
    const provision = makeProvision({ placement: 'local' });
    const { impl } = fakeFetch(provision);
    const outDir = join(tmpdir(), 'claw-provisioner-test-never-created', 'rendered');

    const result = await runProvision({
      kernelBaseUrl: 'https://kernel.test',
      provisionId: 'prov_1',
      operatorToken: 'owner-token',
      dryRun: true,
      outDir,
      fetchImpl: impl,
    });

    expect(result.filesWritten.some((p) => p.includes('SOUL.md'))).toBe(true);
    expect(result.outDir).toBe(outDir);
  });
});

describe('runProvision — hosted, non-dry-run', () => {
  it('runs compose build+up and sends the boot-status callback', async () => {
    const provision = makeProvision();
    const { impl, calls } = fakeFetch(provision);
    const execCompose = vi.fn().mockResolvedValue(undefined);

    const outDir = makeTempDir();
    const composeDir = makeTempDir();
    const result = await runProvision({
      kernelBaseUrl: 'https://kernel.test',
      provisionId: 'prov_1',
      operatorToken: 'owner-token',
      runnerToken: 'runner-secret',
      outDir,
      composeDir,
      fetchImpl: impl,
      execCompose,
    });

    expect(execCompose).toHaveBeenNthCalledWith(1, ['build'], composeDir);
    expect(execCompose).toHaveBeenNthCalledWith(2, ['up', '-d'], composeDir);
    expect(result.composeRan).toBe(true);
    expect(result.callbackSent).toBe(true);

    const callback = calls.find((c) => c.url.endsWith('/callback'));
    expect(callback).toBeTruthy();
    expect(callback?.init?.headers).toMatchObject({ 'x-provisioner-runner-token': 'runner-secret' });
    expect(JSON.parse(String(callback?.init?.body))).toEqual({ status: 'booted' });
  });

  it('does not run compose or send a callback for a local placement', async () => {
    const provision = makeProvision({ placement: 'local' });
    const { impl, calls } = fakeFetch(provision);
    const execCompose = vi.fn();

    const result = await runProvision({
      kernelBaseUrl: 'https://kernel.test',
      provisionId: 'prov_1',
      operatorToken: 'owner-token',
      runnerToken: 'runner-secret',
      outDir: makeTempDir(),
      fetchImpl: impl,
      execCompose,
    });

    expect(execCompose).not.toHaveBeenCalled();
    expect(result.composeRan).toBe(false);
    expect(result.callbackSent).toBe(false);
    expect(calls.some((c) => c.url.endsWith('/callback'))).toBe(false);
  });
});

describe('runProvision — validation', () => {
  it.each(['did:imajin:person', 'did:imajin:org'])('preserves staged staff skills and USER while refreshing distributed skills for %s', async servingDid => {
    const provision = makeProvision({ harness: 'openclaw', placement: 'local', servingDid,
      model: { provider: 'fixture', via: 'kernel-passthrough', workspace: staffConfig } });
    let rendered = renderOpenClaw(generateEnvelope({ ...staffInput, ownerDid: servingDid,
      agentDid: provision.agentDid!, staffWorkspace: { ...manifestWorkspace, source: staffConfig.source } }));
    const actingDid = servingDid.endsWith(':org') ? servingDid : undefined;
    const impl = vi.fn(async (url, init) => {
      expect(init?.headers).toEqual({ Authorization: 'Bearer unused', ...(actingDid ? { 'x-acting-as': actingDid } : {}) });
      return Response.json(String(url).endsWith('/bundle') ? rendered : { provision });
    }) as unknown as typeof fetch;
    const outDir = makeTempDir();
    const options = { kernelBaseUrl: 'https://kernel.example', provisionId: provision.id,
      operatorToken: 'unused', actingDid, outDir, fetchImpl: impl };
    await runProvision(options);
    const workspace = join(outDir, 'openclaw');
    writeFileSync(join(workspace, 'skills/personal/SKILL.md'), 'Staff skill\r\n');
    writeFileSync(join(workspace, 'USER.md'), 'Staff user\r\n');
    rendered = { ...rendered, files: rendered.files.map(file => file.relativePath === 'openclaw/skills/imajin/SKILL.md'
      ? { ...file, content: 'Updated distributed skill\n' } : file) };
    await runProvision(options);
    expect(readFileSync(join(workspace, 'skills/personal/SKILL.md'), 'utf8')).toBe('Staff skill\r\n');
    expect(readFileSync(join(workspace, 'USER.md'), 'utf8')).toBe('Staff user\r\n');
    expect(readFileSync(join(workspace, 'skills/imajin/SKILL.md'), 'utf8')).toBe('Updated distributed skill\n');
    expect(readFileSync(join(workspace, 'BOX.md'), 'utf8')).toContain(servingDid);
  });
  it('refuses to overwrite an installed workspace with thin legacy instructions', async () => {
    const { impl } = fakeFetch(makeProvision({ harness: 'openclaw' }));
    await expect(runProvision({ kernelBaseUrl: 'https://kernel.example', provisionId: 'prov_1',
      operatorToken: 'unused', workspaceDir: makeTempDir(), fetchImpl: impl })).rejects.toThrow('requires a pinned staff template source');
  });
  it.each(['local', 'hosted'] as const)('applies a pinned %s bundle without running compose or sending a boot callback', async placement => {
    const provision = makeProvision({ harness: 'openclaw', placement,
      servingDid: 'did:imajin:org', model: { provider: 'fixture', via: 'kernel-passthrough', workspace: staffConfig } });
    const rendered = renderOpenClaw(generateEnvelope({ ...staffInput, ownerDid: provision.servingDid,
      agentDid: provision.agentDid!, staffWorkspace: { ...staffInput.staffWorkspace!, source: staffConfig.source } }));
    const impl = vi.fn(async (url, init) => {
      expect(init?.headers).toMatchObject({ 'x-acting-as': provision.servingDid });
      return Response.json(String(url).endsWith('/bundle') ? rendered : { provision });
    }) as unknown as typeof fetch;
    const workspaceDir = makeTempDir();
    const execCompose = vi.fn();
    const result = await runProvision({
      kernelBaseUrl: 'https://kernel.example', provisionId: provision.id, operatorToken: 'unused',
      runnerToken: 'unused', execCompose, firstRunAnswered: true,
      actingDid: provision.servingDid, workspaceDir, outDir: makeTempDir(), fetchImpl: impl,
    });
    expect(result.composeRan).toBe(false);
    expect(result.callbackSent).toBe(false);
    expect(execCompose).not.toHaveBeenCalled();
    expect(readFileSync(join(workspaceDir, 'README.md'), 'utf8')).toContain('Fixture role');
    expect(JSON.parse(readFileSync(join(workspaceDir, 'WORKSPACE-RECEIPT.json'), 'utf8')).source).toEqual(staffConfig.source);
  });

  it.each([
    ['fetch', 'Failed to fetch pinned staff bundle'],
    ['receipt', 'receipt mismatch'],
    ['commit', 'receipt mismatch'],
    ['repo', 'receipt mismatch'],
    ['source-path', 'receipt mismatch'],
    ['ownerDid', 'receipt mismatch'],
    ['agentDid', 'receipt mismatch'],
    ['harness', 'Invalid pinned staff bundle'],
    ['path', 'Invalid rendered bundle path'],
    ['tokens', 'Unresolved workspace template token'],
    ['notifications', 'notification configuration missing'],
    ['peer-prefix', 'notification configuration missing'],
  ])('refuses a bad pinned bundle (%s) before writing', async (failure, message) => {
    const provision = makeProvision({ harness: 'openclaw', placement: 'local',
      model: { provider: 'fixture', via: 'kernel-passthrough', workspace: staffConfig } });
    const rendered = renderOpenClaw(generateEnvelope({ ...staffInput, ownerDid: provision.servingDid,
      agentDid: provision.agentDid!, staffWorkspace: { ...staffInput.staffWorkspace!, source: staffConfig.source } }));
    if (['commit', 'repo', 'source-path', 'ownerDid', 'agentDid'].includes(failure)) {
      rendered.files = rendered.files.map(file => {
        if (!file.relativePath.endsWith('WORKSPACE-RECEIPT.json')) return file;
        const receipt = JSON.parse(file.content);
        if (failure === 'ownerDid' || failure === 'agentDid') receipt[failure] = 'did:imajin:foreign';
        else receipt.source[failure === 'source-path' ? 'path' : failure] = 'mismatched';
        return { ...file, content: JSON.stringify(receipt) };
      });
    }
    if (failure === 'receipt') rendered.files = rendered.files.filter(file => !file.relativePath.endsWith('WORKSPACE-RECEIPT.json'));
    if (failure === 'harness') rendered.harness = 'nanoclaw';
    if (failure === 'path') rendered.files = [...rendered.files, { relativePath: '../escape', content: 'bad' }];
    if (failure === 'tokens') rendered.files = [...rendered.files, { relativePath: 'openclaw/HEARTBEAT.md', content: '{{BAD}}' }];
    if (failure === 'notifications') {
      const file = rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!;
      const config = JSON.parse(file.content);
      delete config.plugins.entries.imajin.config.agents.main.wsNotifications;
      file.content = JSON.stringify(config);
    }
    if (failure === 'peer-prefix') {
      const file = rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!;
      const config = JSON.parse(file.content);
      config.hooks.allowedSessionKeyPrefixes = ['agent:main:main'];
      file.content = JSON.stringify(config);
    }
    const impl = vi.fn(async url => String(url).endsWith('/bundle')
      ? failure === 'fetch' ? new Response(null, { status: 403 }) : Response.json(rendered)
      : Response.json({ provision })) as unknown as typeof fetch;
    await expect(runProvision({ kernelBaseUrl: 'https://kernel.example', provisionId: provision.id,
      operatorToken: 'unused', dryRun: true, fetchImpl: impl })).rejects.toThrow(message);
  });
  it('throws for an unsupported harness', async () => {
    const provision = makeProvision({ harness: 'agent-zero' });
    const { impl } = fakeFetch(provision);

    await expect(
      runProvision({ kernelBaseUrl: 'https://kernel.test', provisionId: 'prov_1', operatorToken: 'x', dryRun: true, fetchImpl: impl }),
    ).rejects.toThrow(/not yet implemented/);
  });

  it('throws when the provision has no agent identity yet', async () => {
    const provision = makeProvision({ agentDid: null, status: 'pending' });
    const { impl } = fakeFetch(provision);

    await expect(
      runProvision({ kernelBaseUrl: 'https://kernel.test', provisionId: 'prov_1', operatorToken: 'x', dryRun: true, fetchImpl: impl }),
    ).rejects.toThrow(/no agent identity yet/);
  });

  it('throws when the provision fetch fails', async () => {
    const impl = vi.fn(async () => ({ ok: false, status: 404 }) as unknown as Response);

    await expect(
      runProvision({ kernelBaseUrl: 'https://kernel.test', provisionId: 'prov_missing', operatorToken: 'x', dryRun: true, fetchImpl: impl as unknown as typeof fetch }),
    ).rejects.toThrow(/Failed to fetch provision/);
  });

  it('rejects a provision handle that fails the safe-path-segment allow-list (e.g. path traversal)', async () => {
    const provision = makeProvision({ handle: '../../etc/passwd' });
    const { impl } = fakeFetch(provision);

    await expect(
      runProvision({ kernelBaseUrl: 'https://kernel.test', provisionId: 'prov_1', operatorToken: 'x', dryRun: true, fetchImpl: impl }),
    ).rejects.toThrow(/unexpected characters/);
  });
});

describe('runProvision — openclaw harness (imajin-ai#2186)', () => {
  it('renders an openclaw envelope under deploy/openclaw/rendered/<handle> under dry-run, writing no real files', async () => {
    const provision = makeProvision({ harness: 'openclaw', placement: 'local' });
    const { impl } = fakeFetch(provision);

    const result = await runProvision({
      kernelBaseUrl: 'https://kernel.test',
      provisionId: 'prov_1',
      operatorToken: 'owner-token',
      dryRun: true,
      fetchImpl: impl,
    });

    expect(result.outDir).toContain(join('deploy', 'openclaw', 'rendered', provision.handle));
    expect(result.filesWritten.some((p) => p.endsWith('openclaw.json'))).toBe(true);
    expect(result.filesWritten.some((p) => p.endsWith('USER.md'))).toBe(true);
  });

  it('runs compose build+up and sends the boot-status callback for a hosted openclaw placement, reusing the same hosted code path as nanoclaw', async () => {
    const provision = makeProvision({ harness: 'openclaw', placement: 'hosted' });
    const { impl, calls } = fakeFetch(provision);
    const execCompose = vi.fn().mockResolvedValue(undefined);

    const outDir = makeTempDir();
    const composeDir = makeTempDir();
    const result = await runProvision({
      kernelBaseUrl: 'https://kernel.test',
      provisionId: 'prov_1',
      operatorToken: 'owner-token',
      runnerToken: 'runner-secret',
      outDir,
      composeDir,
      fetchImpl: impl,
      execCompose,
    });

    expect(execCompose).toHaveBeenNthCalledWith(1, ['build'], composeDir);
    expect(execCompose).toHaveBeenNthCalledWith(2, ['up', '-d'], composeDir);
    expect(result.composeRan).toBe(true);
    expect(result.callbackSent).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/callback'))).toBe(true);
  });

  it('passes the runner kernelBaseUrl through to the rendered openclaw.json nodeUrl', async () => {
    const provision = makeProvision({ harness: 'openclaw', placement: 'local' });
    const { impl } = fakeFetch(provision);

    const outDir = makeTempDir();
    const result = await runProvision({
      kernelBaseUrl: 'https://custom-kernel.example',
      provisionId: 'prov_1',
      operatorToken: 'owner-token',
      outDir,
      fetchImpl: impl,
    });

    const openclawJsonPath = result.filesWritten.find((p) => p.endsWith('openclaw.json'))!;
    const written = JSON.parse(readFileSync(openclawJsonPath, 'utf-8')) as { plugins: { entries: { imajin: { config: { nodeUrl: string } } } } };
    expect(written.plugins.entries.imajin.config.nodeUrl).toBe('https://custom-kernel.example');
  });
});
