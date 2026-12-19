import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { mainCoverage } from '../sonar/main-coverage.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = (file) => YAML.parse(readFileSync(join(root, '.github/workflows', file), 'utf8'));
const ci = workflow('ci.yml');
const dev = workflow('deploy-dev.yml');
const sonar = workflow('sonarcloud-main.yml');
const mergedSha = 'a'.repeat(40);
const prSha = 'b'.repeat(40);
const repository = 'ima-jin/imajin-ai';

describe('main push deployment contract', () => {
  it('keeps full CI on PRs and the queue, never main pushes', () => {
    expect(ci.on).toEqual({ pull_request: { branches: ['main'] }, merge_group: null, workflow_dispatch: null });
    expect(Object.keys(ci.jobs)).toEqual(expect.arrayContaining([
      'lint-and-typecheck', 'test-shards', 'test', 'build', 'ci-guards', 'sonarcloud',
    ]));
    expect(ci.jobs.sonarcloud.if).toBe("github.event_name != 'merge_group'");
  });

  it('starts dev directly on main pushes without a CI/Sonar dependency or dispatch bypass', () => {
    expect(dev.on).toEqual({ push: { branches: ['main'] } });
    expect(dev.jobs.deploy.needs).toBeUndefined();
    expect(dev.concurrency).toEqual({ group: 'deploy-dev', 'cancel-in-progress': false });
    expect(dev.permissions).toEqual({ contents: 'read', actions: 'read' });
  });

  it.each([
    ['push', 'refs/heads/main', false, true],
    ['push', 'refs/heads/feature', false, false],
    ['push', 'refs/tags/v1.0.0', false, false],
    ['push', 'refs/heads/main', true, false],
    ['pull_request', 'refs/heads/main', false, false],
    ['merge_group', 'refs/heads/main', false, false],
    ['workflow_run', 'refs/heads/main', false, false],
    ['workflow_dispatch', 'refs/heads/main', false, false],
  ])('deploy authorization: %s / %s / deleted=%s → %s', (event_name, ref, deleted, allowed) => {
    const condition = /^github\.event_name == '([^']+)' && github\.ref == '([^']+)' && github\.event\.deleted == (true|false)$/.exec(dev.jobs.deploy.if);
    expect(condition).not.toBeNull();
    const [, requiredEvent, requiredRef, requiredDeleted] = condition;
    expect(event_name === requiredEvent && ref === requiredRef && String(deleted) === requiredDeleted).toBe(allowed);
  });

  it.each(['success', 'missing', 'not-ancestor'])(
    'deploys only the authorized push SHA, not a racing main tip (%s)', (outcome) => {
      const step = dev.jobs.deploy.steps.find((step) => step.name === 'Pull latest');
      expect(dev.jobs.deploy.env.DEPLOY_SHA).toBe('${{ github.sha }}');
      const directory = mkdtempSync(join(tmpdir(), 'main-push-'));
      const log = join(directory, 'git.log');
      writeFileSync(join(directory, 'git'), `#!/bin/sh
printf '%s\\n' "$*" >> "$GIT_LOG"
if [ "$1" = cat-file ] && [ "$OUTCOME" = missing ]; then exit 1; fi
if [ "$1" = merge-base ] && [ "$OUTCOME" = not-ancestor ]; then exit 1; fi
`, { mode: 0o755 });
      const shell = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
      const result = spawnSync(shell, ['-e', '-c', step.run], {
        env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, DEPLOY_SHA: mergedSha, GIT_LOG: log, OUTCOME: outcome },
        encoding: 'utf8',
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(outcome === 'success' ? 0 : 1);
      const commands = readFileSync(log, 'utf8');
      expect(commands).not.toContain('reset --hard origin/main');
      expect(commands.includes(`reset --hard ${mergedSha}`)).toBe(outcome === 'success');
    },
  );

  it('runs a slim main scan on every push, with unchanged quality-gate settings and real coverage', () => {
    expect(sonar.on).toEqual({ push: { branches: ['main'] } });
    expect(sonar.concurrency).toBeUndefined(); // No collapsed pending analyses.
    expect(Object.keys(sonar.jobs)).toEqual(['sonarcloud']);
    const steps = sonar.jobs.sonarcloud.steps;
    expect(steps[0].with).toEqual({ ref: '${{ github.sha }}', 'fetch-depth': 0 });
    expect(steps.find((step) => step.id === 'coverage').with.script).toContain('await mainCoverage({ github, context, core })');
    const download = steps.find((step) => step.name === 'Download merged PR coverage');
    expect(download.with).toMatchObject({ name: 'coverage-lcov', path: 'coverage', 'run-id': '${{ steps.coverage.outputs.run_id }}' });
    const preflight = steps.find((step) => step.name === 'Require coverage and Sonar credentials');
    expect(preflight.run).toContain('test -s coverage/lcov.info');
    expect(preflight.run).toContain('test -n "$SONAR_TOKEN"');
    const scan = steps.at(-1);
    expect(scan.uses).toBe(ci.jobs.sonarcloud.steps.find((step) => step.name === 'SonarCloud Scan').uses);
    expect(scan.with.args).toContain('-Dsonar.branch.name=main');
    expect(scan.with.args).toContain('-Dsonar.scm.revision=${{ github.sha }}');
    expect(JSON.stringify(sonar)).not.toMatch(/pnpm|vitest|sonar\.coverage\.exclusions|sonar\.qualitygate\.wait=false/);
    expect(ci.jobs.test.steps.at(-1).with['retention-days']).toBe(14);
  });

  it('inventories every completion consumer and preserves the release/tag/production gates', () => {
    const consumers = readdirSync(join(root, '.github/workflows'))
      .filter((file) => file.endsWith('.yml') && workflow(file).on?.workflow_run)
      .map((file) => [file, workflow(file).on.workflow_run.workflows]);
    expect(consumers).toEqual([
      ['relay-conformance.yml', ['Deploy to Dev']],
      ['smoke-sdk-install.yml', ['Publish Packages']],
      ['sonarcloud-fork.yml', ['CI']],
    ]);
    expect(workflow('relay-conformance.yml').jobs.conformance.if).toBe(
      "github.event_name != 'workflow_run' || github.event.workflow_run.conclusion == 'success'",
    );
    expect(workflow('sonarcloud-fork.yml').jobs.scan.if).toBe("github.event.workflow_run.event == 'pull_request'");
    expect(Object.keys(workflow('release.yml').on)).toEqual(['workflow_dispatch']);
    expect(workflow('tag-release.yml').on.push).toEqual({ branches: ['main'] });
    expect(workflow('tag-release.yml').jobs['publish-npm']).toBeUndefined();
    expect(workflow('deploy-prod.yml').jobs['publish-npm'].uses).toBe('./.github/workflows/publish-packages.yml');
    expect(workflow('deploy-prod.yml').on.push).toEqual({ tags: ['v*'] });
    expect(workflow('deploy-prod.yml').jobs.deploy.environment).toBe('production');
    expect(workflow('publish-packages.yml').on.push).toEqual({ tags: ['packages-v*'] });
  });

  it('documents the live-protection dependency and removal of the second CI wait', () => {
    const doc = readFileSync(join(root, 'docs/ops/DEPLOY-POSTURE.md'), 'utf8');
    expect(doc).toContain('cannot enumerate bypass actors');
    expect(doc).toContain('run for the exact push SHA');
    expect(doc).toContain('merge queue and the six required CI contexts');
    expect(doc).toContain('without waiting for another CI run');
    expect(doc).toContain('immutable event SHA');
    // Actual ≈757s savings require a post-merge run, not an invented unit timing.
    expect(dev.on.workflow_run).toBeUndefined();
    expect(ci.on.push).toBeUndefined();
  });
});

describe('dev exact-SHA merge-queue authorization', () => {
  const step = dev.jobs.deploy.steps[0];
  // Load the actual reviewed workflow step as a temporary module, with only a
  // mocked read-only Actions client. No expression evaluator or network call.
  const directory = mkdtempSync(join(tmpdir(), 'queue-guard-'));
  const modulePath = join(directory, 'step.mjs');
  writeFileSync(modulePath, `export default async function({ github, context, core }) {\n${step.with.script}\n}`);
  const check = async (fixture) => (await import(pathToFileURL(modulePath).href)).default(fixture);

  function queueFixture() {
    const run = {
      head_sha: mergedSha, event: 'merge_group', path: '.github/workflows/ci.yml',
      repository: { full_name: repository }, status: 'completed', conclusion: 'success',
    };
    const runs = [run];
    return {
      run, runs, context: { repo: { owner: 'ima-jin', repo: 'imajin-ai' }, sha: mergedSha },
      github: { rest: { actions: { listWorkflowRuns: vi.fn() } }, paginate: vi.fn(async () => runs) },
      core: { info: vi.fn() },
    };
  }

  it('checks completed queue evidence before any git/install/build/deploy step', async () => {
    expect(step.name).toBe('Require successful merge queue for this exact push');
    expect(step.uses).toMatch(/^actions\/github-script@[a-f0-9]{40}$/);
    const f = queueFixture();
    await check(f);
    expect(f.github.paginate).toHaveBeenCalledWith(f.github.rest.actions.listWorkflowRuns, {
      ...f.context.repo, workflow_id: 'ci.yml', head_sha: mergedSha, event: 'merge_group', per_page: 100,
    });
    expect(f.core.info).toHaveBeenCalledWith(`Verified successful merge-queue CI for ${mergedSha}`);
  });

  it.each([
    ['no queue run / bypass push', (f) => { f.runs.length = 0; }],
    ['other SHA', (f) => { f.run.head_sha = prSha; }],
    ['PR CI only', (f) => { f.run.event = 'pull_request'; }],
    ['main push CI only', (f) => { f.run.event = 'push'; }],
    ['wrong workflow', (f) => { f.run.path = '.github/workflows/other.yml'; }],
    ['wrong repository', (f) => { f.run.repository.full_name = 'ima-jin/other'; }],
    ['incomplete queue', (f) => { f.run.status = 'in_progress'; }],
    ['failed queue', (f) => { f.run.conclusion = 'failure'; }],
    ['cancelled queue', (f) => { f.run.conclusion = 'cancelled'; }],
    ['skipped queue', (f) => { f.run.conclusion = 'skipped'; }],
  ])('refuses dev without successful exact-SHA queue evidence: %s', async (_label, mutate) => {
    const f = queueFixture();
    mutate(f);
    await expect(check(f)).rejects.toThrow('refusing dev deployment');
    expect(f.core.info).not.toHaveBeenCalled();
  });

  it('fails closed on missing Actions permission or API failure', async () => {
    const f = queueFixture();
    f.github.paginate.mockRejectedValue(new Error('Forbidden'));
    await expect(check(f)).rejects.toThrow('Forbidden');
    expect(f.core.info).not.toHaveBeenCalled();
  });
});

function fixture() {
  const context = {
    eventName: 'push', ref: 'refs/heads/main', sha: mergedSha,
    repo: { owner: 'ima-jin', repo: 'imajin-ai' }, payload: { deleted: false },
  };
  const pr = {
    number: 123, merged_at: '2026-12-02T00:00:00Z', merge_commit_sha: mergedSha,
    base: { ref: 'main', repo: { full_name: repository } },
    head: { sha: prSha, repo: { full_name: repository } },
  };
  const run = {
    id: 456, path: '.github/workflows/ci.yml',
    repository: { full_name: repository }, head_repository: { full_name: repository },
    head_sha: prSha, event: 'pull_request', status: 'completed', conclusion: 'success',
  };
  const artifact = { name: 'coverage-lcov', expired: false, size_in_bytes: 100 };
  const prs = [pr], runs = [run], artifacts = [artifact];
  const rest = { repos: { listPullRequestsAssociatedWithCommit: vi.fn() },
    actions: { listWorkflowRuns: vi.fn(), listWorkflowRunArtifacts: vi.fn() } };
  const responses = new Map([
    [rest.repos.listPullRequestsAssociatedWithCommit, prs],
    [rest.actions.listWorkflowRuns, runs], [rest.actions.listWorkflowRunArtifacts, artifacts],
  ]);
  const github = { rest, paginate: vi.fn(async (method) => responses.get(method)) };
  const core = { setOutput: vi.fn(), info: vi.fn() };
  return { github, context, core, pr, run, artifact, prs, runs, artifacts };
}

describe('main Sonar coverage provenance', () => {
  it.each([repository, 'ima-jin/contributor-fork'])('selects the successful merged head, including forks (%s)', async (headRepo) => {
    const f = fixture();
    f.pr.head.repo.full_name = headRepo;
    f.run.head_repository.full_name = headRepo;
    await mainCoverage(f);
    expect(f.core.setOutput).toHaveBeenCalledWith('run_id', '456');
    expect(f.github.paginate).toHaveBeenCalledWith(f.github.rest.actions.listWorkflowRuns, {
      ...f.context.repo, workflow_id: 'ci.yml', head_sha: prSha,
      event: 'pull_request', status: 'success', per_page: 100,
    });
    expect(f.github.paginate).toHaveBeenCalledWith(f.github.rest.actions.listWorkflowRunArtifacts, {
      ...f.context.repo, run_id: 456, per_page: 100,
    });
  });

  it.each([
    ['non-push', (f) => { f.context.eventName = 'workflow_dispatch'; }],
    ['non-main', (f) => { f.context.ref = 'refs/heads/feature'; }],
    ['deletion', (f) => { f.context.payload.deleted = true; }],
    ['invalid SHA', (f) => { f.context.sha = 'main'; }],
    ['unmerged PR', (f) => { f.pr.merged_at = null; }],
    ['different merge', (f) => { f.pr.merge_commit_sha = prSha; }],
    ['different base', (f) => { f.pr.base.ref = 'other'; }],
    ['different repository', (f) => { f.pr.base.repo.full_name = 'ima-jin/other'; }],
    ['missing PR', (f) => { f.prs.length = 0; }],
    ['ambiguous PR', (f) => { f.prs.push(f.pr); }],
    ['missing CI', (f) => { f.runs.length = 0; }],
    ['wrong workflow', (f) => { f.run.path = '.github/workflows/other.yml'; }],
    ['wrong CI repository', (f) => { f.run.repository.full_name = 'ima-jin/other'; }],
    ['wrong head repository', (f) => { f.run.head_repository.full_name = 'ima-jin/other'; }],
    ['missing head repository', (f) => { f.run.head_repository = null; }],
    ['stale head', (f) => { f.run.head_sha = mergedSha; }],
    ['wrong CI event', (f) => { f.run.event = 'push'; }],
    ['incomplete CI', (f) => { f.run.status = 'in_progress'; }],
    ['failed CI', (f) => { f.run.conclusion = 'failure'; }],
    ['missing artifact', (f) => { f.artifacts.length = 0; }],
    ['wrong artifact', (f) => { f.artifact.name = 'test-blob'; }],
    ['expired artifact', (f) => { f.artifact.expired = true; }],
    ['empty artifact', (f) => { f.artifact.size_in_bytes = 0; }],
    ['ambiguous artifact', (f) => { f.artifacts.push(f.artifact); }],
  ])('fails closed without publishing a coverage run ID: %s', async (_label, mutate) => {
    const f = fixture();
    mutate(f);
    await expect(mainCoverage(f)).rejects.toThrow();
    expect(f.core.setOutput).not.toHaveBeenCalled();
  });

  it('propagates API permission/network failures instead of scanning without coverage', async () => {
    const f = fixture();
    f.github.paginate.mockRejectedValue(new Error('Forbidden'));
    await expect(mainCoverage(f)).rejects.toThrow('Forbidden');
    expect(f.core.setOutput).not.toHaveBeenCalled();
  });
});
