import { expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

it('prebuilt artifact imports without starting and boots through current symlink with caller auth', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'imajin-artifact-'));
  const kernel = createServer((request, response) => {
    expect(request.url).toBe('/infer/v1/models/usable');
    expect(request.headers.authorization).toMatch(/^Bearer /);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'kernel:model', object: 'model' }] }));
  });
  let child;
  try {
    const root = resolve(import.meta.dirname, '../..');
    // The deployed build runs this prerequisite off-box too.
    execFileSync('pnpm', ['exec', 'turbo', 'run', 'build', '--filter=@imajin/auth...', '--output-logs=errors-only'], {
      cwd: root, stdio: 'pipe', timeout: 90_000, shell: process.platform === 'win32',
    });
    execFileSync(process.execPath, ['scripts/build-agent-passthrough.mjs'], {
      cwd: root, stdio: 'pipe', timeout: 30_000,
    });
    const sha = execFileSync('git', ['-c', `safe.directory=${root}`, 'rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const artifact = await readFile(join(root, 'data/infer-passthrough', `${sha}.mjs.gz`));
    const metadata = JSON.parse(await readFile(join(root, 'data/infer-passthrough', `${sha}.json`), 'utf8'));
    expect(metadata.sha256).toBe(createHash('sha256').update(artifact).digest('hex'));
    const releaseDirectory = join(directory, 'releases', sha);
    await mkdir(releaseDirectory, { recursive: true });
    await writeFile(join(releaseDirectory, 'server.mjs'), gunzipSync(artifact));
    await symlink(releaseDirectory, join(directory, 'current'), 'junction');
    const entrypoint = join(directory, 'current', 'server.mjs');
    for (const argv of ['delete process.argv[1]', 'process.argv[1] = process.execPath']) {
      const output = execFileSync(process.execPath, ['--input-type=module', '-e',
        `${argv}; await import(${JSON.stringify(pathToFileURL(entrypoint).href)}); console.log('imported');`], {
        cwd: directory, encoding: 'utf8', timeout: 10_000,
      });
      expect(output.trim()).toBe('imported');
    }
    kernel.listen(0, '127.0.0.1');
    await once(kernel, 'listening');
    const portProbe = createServer();
    portProbe.listen(0, '127.0.0.1');
    await once(portProbe, 'listening');
    const port = portProbe.address().port;
    await new Promise(resolve => portProbe.close(resolve));
    child = spawn(process.execPath, [entrypoint], {
      cwd: join(directory, 'current'), stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
        INFER_PROXY_AUTH_MODE: 'agent', INFER_PROXY_HOST: '127.0.0.1', INFER_PROXY_PORT: String(port),
        KERNEL_BASE_URL: `http://127.0.0.1:${kernel.address().port}` },
    });
    let diagnostics = '';
    child.stderr.on('data', chunk => { diagnostics += chunk.toString(); });
    const origin = `http://127.0.0.1:${port}`;
    let healthy = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      expect(child.exitCode, diagnostics).toBeNull();
      let response;
      try {
        response = await fetch(`${origin}/health`);
      } catch {
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, authMode: 'agent', credentialRequired: true });
      healthy = true;
      break;
    }
    expect(healthy, diagnostics).toBe(true);
    expect((await fetch(`${origin}/healthz`)).status).toBe(200);
    expect((await fetch(`${origin}/v1/models`)).status).toBe(401);
    // Shape-only token for the fake kernel, not a usable credential.
    const token = [
      Buffer.from(JSON.stringify({ typ: 'app+jwt', alg: 'EdDSA' })).toString('base64url'),
      Buffer.from(JSON.stringify({ azp: 'did:imajin:agent', sub: 'did:imajin:owner', exp: Date.now() / 1000 + 60 })).toString('base64url'),
      'not-a-signature',
    ].join('.');
    const models = await fetch(`${origin}/v1/models`, { headers: { Authorization: `Bearer ${token}` } });
    expect(models.status).toBe(200);
    expect((await models.json()).data).toEqual([{ id: 'kernel:model', object: 'model' }]);
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    kernel.closeAllConnections();
    await new Promise(resolve => kernel.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
