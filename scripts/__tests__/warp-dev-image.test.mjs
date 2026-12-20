import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { runInNewContext } from 'node:vm';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const dockerfile = read('infra/warp/Dockerfile');
const workflow = YAML.parse(read('.github/workflows/warp-dev-image.yml'));
const manifest = JSON.parse(read('package.json'));
const verify = read('infra/warp/verify.sh');
const runbook = read('infra/warp/README.md');

describe('Warp warm image contract', () => {
  it.each([
    ['22.24.0', 'pnpm@9.15.0', true],
    ['24.0.0', 'pnpm@9.15.0', false],
    ['22.24.0', 'pnpm@latest', false],
    ['22.24.0', 'pnpm@9', false],
    ['22.24.0', 'npm@9.15.0', false],
    ['22.24.0', 'pnpm@9.15.0; unexpected-command', false],
  ])('toolchain validation: Node %s / %s allowed=%s', (node, packageManager, allowed) => {
    const code = /RUN node -e '([^']+)'/.exec(dockerfile)[1].replace(/\\\n\s*/g, ' ');
    const check = () => runInNewContext(code, {
      require: () => ({ engines: { node: manifest.engines.node }, packageManager }),
      process: { versions: { node }, exit: () => { throw new Error('invalid toolchain'); } },
    });
    if (allowed) expect(check).not.toThrow();
    else expect(check).toThrow('invalid toolchain');
  });

  it('pins both upstream indexes and matches the root Node and pnpm contracts', () => {
    expect(dockerfile).toMatch(/^FROM warpdotdev\/dev-base@sha256:[a-f0-9]{64} AS toolchain$/m);
    expect(dockerfile).toContain(`# Node ${manifest.engines.node} (bookworm-slim).`);
    expect(dockerfile).toMatch(/^FROM node@sha256:[a-f0-9]{64} AS node$/m);
    expect(dockerfile).toContain('process.versions.node !== p.engines.node');
    expect(dockerfile).toContain('require("/tmp/warp-package.json").packageManager');
    expect(dockerfile).toContain('USER agent');
  });

  it('exports a shared writable store with dev dependencies and no lifecycle execution', () => {
    expect(dockerfile).toContain('ENV npm_config_store_dir=/opt/pnpm/store');
    expect(dockerfile).toContain('ENV npm_config_package_import_method=copy');
    expect(dockerfile).toContain('COPY --chown=agent:agent package.json pnpm-lock.yaml pnpm-workspace.yaml ./');
    expect(dockerfile).toContain('pnpm fetch --frozen-lockfile --ignore-scripts');
    expect(dockerfile).toContain('chown -R agent:agent /opt/pnpm');
    expect(dockerfile).not.toMatch(/--prod|--mount=type=cache/);
  });

  it('does not admit secrets, arbitrary source, or credential build inputs', () => {
    const patterns = read('infra/warp/Dockerfile.dockerignore').split('\n')
      .filter((line) => line && !line.startsWith('#'));
    expect(patterns).toEqual(['**', '!package.json', '!pnpm-lock.yaml', '!pnpm-workspace.yaml']);
    expect(dockerfile).not.toMatch(/^\s*(ARG|ADD)\s|COPY\s+\.\s/gm);
    const build = workflow.jobs.publish.steps.find((step) => step.name === 'Publish immutable and main tags');
    expect(build.with.secrets).toBeUndefined();
    expect(build.with['build-args']).toBeUndefined();
    for (const job of Object.values(workflow.jobs)) {
      expect(job.steps[0].with['persist-credentials']).toBe(false);
    }
  });

  it('rebuilds on lockfile, toolchain manifest, workspace, image and workflow changes', () => {
    expect(workflow.on.push.branches).toEqual(['main']);
    expect(workflow.on.push.paths).toEqual(expect.arrayContaining([
      'pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml',
      'infra/warp/**', '.github/workflows/warp-dev-image.yml',
    ]));
    expect(workflow.on).toHaveProperty('workflow_dispatch');
    expect(workflow.on.pull_request.branches).toEqual(['main']);
  });

  it('grants package writes only to a main-only publisher after successful verification', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.jobs.verify.permissions).toBeUndefined();
    expect(workflow.jobs.publish.permissions).toEqual({ contents: 'read', packages: 'write' });
    expect(workflow.jobs.publish.needs).toBe('verify');
    expect(workflow.jobs.publish.if).toBe(
      "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
    );
    expect(JSON.stringify(workflow.jobs.verify)).not.toContain('secrets.');
    const build = workflow.jobs.publish.steps.find((step) => step.name === 'Publish immutable and main tags');
    expect(build.with.push).toBe(true);
    expect(build.with.tags.trim().split('\n')).toEqual([
      'ghcr.io/ima-jin/warp-dev:${{ github.sha }}', 'ghcr.io/ima-jin/warp-dev:main',
    ]);
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps.filter((step) => step.uses)) {
        expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
      }
    }
  });

  it.each([
    ['push', 'refs/heads/main', true],
    ['workflow_dispatch', 'refs/heads/main', true],
    ['push', 'refs/heads/feature', false],
    ['workflow_dispatch', 'refs/heads/feature', false],
    ['pull_request', 'refs/heads/main', false],
    ['pull_request_target', 'refs/heads/main', false],
    ['merge_group', 'refs/heads/main', false],
    ['push', 'refs/tags/main', false],
  ])('publish boundary: %s / %s allowed=%s', (event_name, ref, allowed) => {
    expect(runInNewContext(workflow.jobs.publish.if, { github: { ref, event_name } })).toBe(allowed);
  });

  it('proves offline retrieval and records one comparable cold/warm sample', () => {
    expect(verify).toContain('run_install cold warp-dev:toolchain bridge --prefer-offline');
    expect(verify).toContain('run_install warm "$image" none --offline');
    expect(verify).toContain('pnpm install --frozen-lockfile --ignore-scripts "$INSTALL_MODE"');
    expect(verify).toContain('install_ms=');
    expect(verify).toContain('test -w "$npm_config_store_dir"');
    expect(verify).toContain('pnpm config get package-import-method');
    expect(verify).toContain('process.versions.node !== p.engines.node');
    expect(workflow.jobs.verify.steps.at(-1).run).toContain('GITHUB_STEP_SUMMARY');
  });

  it('fails public-access verification without using the authenticated Docker config', () => {
    const probe = workflow.jobs.publish.steps.at(-1);
    expect(probe.name).toBe('Require anonymous pull access');
    expect(probe.run).toContain('docker --config "$(mktemp -d)" manifest inspect "$IMAGE"');
    expect(probe.run).not.toContain('|| true');
    expect(probe.env.IMAGE).toBe('ghcr.io/ima-jin/warp-dev:${{ github.sha }}');
  });

  it('documents operator-only visibility, image selection, digest bumps and honest timing scope', () => {
    for (const text of [
      'image field', 'L2DO7swtN7Ku3G7gVPwziI', 'Public',
      'docker buildx imagetools inspect warpdotdev/dev-base:latest',
      'pnpm install --frozen-lockfile --prefer-offline --loglevel=error',
      'not** end-to-end Warp environment setup timings',
    ]) expect(runbook).toContain(text);
  });
});
