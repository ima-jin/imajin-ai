import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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

  it('requires a successful production-gated deploy, without a condition that can bypass needs', () => {
    expect(prod.jobs.deploy.environment).toBe('production');
    expect(publish.needs).toBe('deploy');
    // No always(), failure(), or other override of GitHub's default success().
    expect(publish.if).toBeUndefined();
    expect(publish['continue-on-error']).toBeUndefined();
    expect(prod.jobs.deploy['continue-on-error']).toBeUndefined();
    expect(publish.with).toEqual({
      package: 'all', registries: 'npmjs', ref: '${{ needs.deploy.outputs.deployed_sha }}',
    });
    expect(prod.concurrency).toEqual({ group: 'deploy-prod', 'cancel-in-progress': false });
  });

  it('binds the executing npm job to production and grants OIDC on both sides of the call', () => {
    // GitHub forbids environment on a jobs.<id>.uses caller. The npmjs input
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
