import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');
const workflow = (name) => YAML.parse(read(`.github/workflows/${name}`));
const prod = workflow('deploy-prod.yml');
const reusable = workflow('publish-packages.yml');
const publish = prod.jobs['publish-npm'];
const actual = reusable.jobs.publish;
const sha = 'a'.repeat(40);
const repository = 'ima-jin/imajin-ai';
const shell = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const guard = actual.steps.find((step) => step.name === 'Require production deploy caller for npm publication');
const npmStep = actual.steps.find((step) => step.name === 'Publish to npmjs.org');
const mirrorStep = actual.steps.find((step) => step.name === 'Publish to GitHub Packages');

function runRegistryStep(step, failedRegistry = '') {
  const directory = mkdtempSync(join(tmpdir(), 'registry-step-'));
  mkdirSync(join(directory, 'scripts'));
  writeFileSync(join(directory, 'scripts/publish-package.sh'), `#!/bin/bash
printf '%s\\n' "$*" >> calls
if [[ "$2" == "$FAILED_REGISTRY" ]]; then exit 7; fi
`);
  const script = step.run
    .replaceAll('${{ steps.params.outputs.list }}', reusable.env.ALL_PACKAGES)
    .replaceAll('${{ steps.params.outputs.dry_run }}', 'false');
  const result = spawnSync(shell, ['-e', '-c', script], {
    cwd: directory,
    env: { ...process.env, FAILED_REGISTRY: failedRegistry },
    encoding: 'utf8',
  });
  return { ...result, calls: readFileSync(join(directory, 'calls'), 'utf8').trim().split('\n') };
}

describe('production npm publication contract', () => {
  it('has exactly one reusable publish caller, in deploy-prod, never tag-release', () => {
    const callers = readdirSync(join(root, '.github/workflows'))
      .filter((name) => name.endsWith('.yml'))
      .flatMap((name) => Object.entries(workflow(name).jobs)
        .filter(([, job]) => job.uses === './.github/workflows/publish-packages.yml')
        .map(([id]) => `${name}:${id}`));
    expect(callers).toEqual(['deploy-prod.yml:publish-npm']);
    expect(Object.keys(workflow('tag-release.yml').jobs)).toEqual(['tag-and-deploy', 'close-out']);
    expect(JSON.stringify(workflow('tag-release.yml'))).not.toMatch(/npm publish|publish-package|NPM_TOKEN|id-token/);
  });

  it('runs npm first, with default success gating and isolated registry credentials', () => {
    expect(actual.steps.indexOf(npmStep)).toBeLessThan(actual.steps.indexOf(mirrorStep));
    expect(npmStep.if).toBe("steps.params.outputs.do_npmjs == 'true'");
    // No always()/failure() override: npm failure skips the mirror in Actions.
    expect(mirrorStep.if).toBe("steps.params.outputs.do_ghp == 'true'");
    for (const step of [npmStep, mirrorStep]) {
      expect(step['continue-on-error']).toBeUndefined();
    }
    expect(npmStep.env).toEqual({ NODE_AUTH_TOKEN: '', NPM_FALLBACK_TOKEN: '${{ secrets.NPM_TOKEN }}' });
    expect(mirrorStep.env).toEqual({ NODE_AUTH_TOKEN: '${{ secrets.GITHUB_TOKEN }}' });
  });

  it.each([
    ['npm', npmStep, 'https://registry.npmjs.org'],
    ['mirror', mirrorStep, 'https://npm.pkg.github.com'],
  ])('%s publishes the entire release list without changing source/version between registries', (_label, step, registry) => {
    const result = runRegistryStep(step);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual(reusable.env.ALL_PACKAGES.split(' ').map((pkg) => `${pkg} ${registry} false`));
    // A single checkout and build precede both registry steps; neither mutates versions.
    expect(actual.steps.filter((entry) => entry.uses === 'actions/checkout@v4')).toHaveLength(1);
    expect(step.run).not.toMatch(/git (checkout|reset)|bump|npm version|pnpm version/);
  });

  it.each([
    ['npm', npmStep, 'https://registry.npmjs.org', 7],
    ['mirror', mirrorStep, 'https://npm.pkg.github.com', 1],
  ])('%s failure fails the step and stops the package loop', (_label, step, registry, status) => {
    const result = runRegistryStep(step, registry);
    expect(result.status).toBe(status);
    expect(result.calls).toHaveLength(1);
    if (step === mirrorStep) {
      expect(result.stdout).toContain('::error title=GitHub Packages mirror failed::');
      expect(result.stdout).toContain('npmjs publications are unchanged');
    }
  });

  it('documents the mirror, irreversible operator visibility action and real-release proof in both guides', () => {
    for (const path of ['docs/npm-publishing.md', 'docs/packages/PUBLISHING.md']) {
      const doc = read(path);
      for (const fragment of [
        '`ALL_PACKAGES`', '`registries: both`', 'deployed SHA', 'GitHub Packages',
        '`fair`', '`db`', '`cid`', '`tokens`', '`vault-core`',
        'cannot make a public package private again', '`@ima-jin/pay`',
      ]) expect(doc).toContain(fragment);
    }
    const doc = read('docs/npm-publishing.md');
    expect(doc).toContain('npm view @ima-jin/<name>@<version> version');
    expect(doc).toContain('do_ghp=true');
    expect(doc).toContain('Both must return the exact committed version for all 12 packages');
    expect(read('docs/packages/PUBLISHING.md')).not.toContain('git push origin packages-v');
  });

  it('requires a successful production-gated deploy, without a condition that can bypass needs', () => {
    expect(prod.jobs.deploy.environment).toBe('production');
    expect(publish.needs).toBe('deploy');
    // No always(), failure(), or other override of GitHub's default success().
    expect(publish.if).toBeUndefined();
    expect(publish['continue-on-error']).toBeUndefined();
    expect(prod.jobs.deploy['continue-on-error']).toBeUndefined();
    expect(publish.with).toEqual({
      package: 'all', registries: 'both', ref: '${{ needs.deploy.outputs.deployed_sha }}',
    });
    expect(prod.concurrency).toBeUndefined();
    expect(prod.jobs.deploy.concurrency).toEqual({ group: 'deploy-prod', 'cancel-in-progress': false });
    // Release tags differ: never key this group by ref, or stale approvals survive.
    expect(publish.concurrency).toEqual({ group: 'deploy-prod-publish', 'cancel-in-progress': true });
    expect(actual['runs-on']).toBe('ubuntu-latest');
    expect(read('.github/workflows/deploy-prod.yml')).toContain('# Default success() blocks publication');
    for (const job of Object.values(prod.jobs)) {
      for (const step of job.steps ?? []) expect(step.if ?? '').not.toContain('always()');
    }
  });

  it('announces the second production approval in the successful deploy summary with its run URL', () => {
    const step = prod.jobs.deploy.steps.at(-1);
    expect(step.name).toBe('Explain npm publish approval');
    expect(step.if).toBeUndefined(); // Default success(): never announce a failed deploy.
    const directory = mkdtempSync(join(tmpdir(), 'publish-summary-'));
    const summary = join(directory, 'summary');
    const result = spawnSync(shell, ['-e', '-c', step.run], {
      env: { ...process.env, GITHUB_STEP_SUMMARY: summary, GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: '123' },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(readFileSync(summary, 'utf8')).toContain('npm publish now awaits a second production approval');
    expect(readFileSync(summary, 'utf8')).toContain(`https://github.com/${repository}/actions/runs/123`);
    const doc = read('docs/npm-publishing.md').replace(/\s+/g, ' ');
    expect(doc).toContain('two `production` approvals: deploy, then npm publish');
    expect(doc).toContain('`deploy-prod-publish`');
    expect(doc).toContain('newer release cancels');
  });

  it('binds the executing npm job to production and grants OIDC on both sides of the call', () => {
    // GitHub forbids environment on a jobs.<id>.uses caller. The both input
    // above selects the production literal on the executing job instead.
    expect(publish.environment).toBeUndefined();
    expect(actual.environment).toEqual({
      name: "${{ (inputs.registries == 'npmjs' || inputs.registries == 'both') && 'production' || '' }}",
    });
    for (const job of [publish, actual]) {
      expect(job.permissions).toMatchObject({ contents: 'read', packages: 'write', 'id-token': 'write' });
    }
    expect(actual.steps.find((step) => step.uses === 'actions/checkout@v4').with.ref).toBe('${{ inputs.ref }}');
    expect(reusable.env.ALL_PACKAGES.split(' ')).toEqual([
      'cid', 'tokens', 'config', 'ui', 'vault-core', 'db', 'fair',
      'auth-client', 'media', 'onboard', 'auth', 'logger',
    ]);
  });

  it('exports the SHA actually reset to, even when the requested ref is a moving branch', () => {
    const source = prod.jobs.deploy.steps.find((step) => step.id === 'source');
    expect(source.env.DEPLOY_REF).toBe('${{ github.event.inputs.ref || github.ref_name }}');
    expect(prod.jobs.deploy.outputs.deployed_sha).toBe('${{ steps.source.outputs.sha }}');
    const directory = mkdtempSync(join(tmpdir(), 'prod-publish-'));
    const output = join(directory, 'output');
    const log = join(directory, 'git.log');
    writeFileSync(join(directory, 'git'), `#!/bin/sh
printf '%s\\n' "$*" >> "$GIT_LOG"
if [ "$1" = rev-parse ]; then printf '%s\\n' "$DEPLOYED_SHA"; fi
`, { mode: 0o755 });
    const result = spawnSync(shell, ['-e', '-c', source.run], {
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, DEPLOY_REF: 'main',
        DEPLOYED_SHA: sha, GITHUB_OUTPUT: output, GIT_LOG: log },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(readFileSync(log, 'utf8')).toContain('reset --hard main\nrev-parse HEAD');
    expect(readFileSync(output, 'utf8')).toBe(`sha=${sha}\n`);
  });

  it('checks the caller before build/publish, including the fallback path', () => {
    expect(guard.if).toBe("steps.params.outputs.do_npmjs == 'true' && steps.params.outputs.dry_run != 'true'");
    expect(guard.env).toEqual({
      CALLER_WORKFLOW: '${{ github.workflow_ref }}',
      REPOSITORY: '${{ github.repository }}',
      PUBLISH_REF: '${{ inputs.ref }}',
    });
    expect(actual.steps.indexOf(guard)).toBeLessThan(actual.steps.findIndex((step) => step.name === 'Build packages'));
    expect(actual.steps.indexOf(guard)).toBeLessThan(actual.steps.findIndex((step) => step.name === 'Publish to npmjs.org'));
    expect(publish.secrets.NPM_TOKEN).toBe('${{ secrets.NPM_TOKEN }}');
  });

  it.each([
    ['production caller/tag', `${repository}/.github/workflows/deploy-prod.yml@refs/tags/v0.9.1`, sha, 0],
    ['production caller/branch', `${repository}/.github/workflows/deploy-prod.yml@refs/heads/main`, sha, 0],
    ['manual npm dispatch', `${repository}/.github/workflows/publish-packages.yml@refs/heads/main`, sha, 1],
    ['old release caller', `${repository}/.github/workflows/tag-release.yml@refs/heads/main`, sha, 1],
    ['other repository', 'ima-jin/other/.github/workflows/deploy-prod.yml@refs/heads/main', sha, 1],
    ['lookalike workflow', `${repository}/.github/workflows/deploy-prod.yml.extra@refs/heads/main`, sha, 1],
    ['moving ref', `${repository}/.github/workflows/deploy-prod.yml@refs/heads/main`, 'main', 1],
    ['missing ref', `${repository}/.github/workflows/deploy-prod.yml@refs/heads/main`, '', 1],
  ])('caller authorization: %s', (_label, caller, ref, status) => {
    const result = spawnSync(shell, ['-e', '-c', guard.run], {
      env: { ...process.env, REPOSITORY: repository, CALLER_WORKFLOW: caller, PUBLISH_REF: ref },
      encoding: 'utf8',
    });
    expect(result.status).toBe(status);
    if (status !== 0) expect(result.stdout).toContain('::error::npm publication requires deploy-prod.yml');
  });

  it('documents all operator-only acceptance and token retirement only after a real OIDC release', () => {
    const doc = read('docs/npm-publishing.md');
    for (const fragment of [
      'Workflow filename: `deploy-prod.yml`', 'Environment name: `production`',
      'Direct publish: allowed', 'onboard auth logger', 'no fallback',
      'provenance for `deploy-prod.yml`', 'revokes the token, removes the Actions secret',
      'reviews removal of fallback plumbing separately',
    ]) expect(doc).toContain(fragment);
    expect(read('.github/workflows/tag-release.yml')).toContain("npm's Trusted Publisher must name deploy-prod.yml");
  });
});
