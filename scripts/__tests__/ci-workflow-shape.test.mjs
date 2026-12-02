/**
 * Shape guard for the CI workflows (#2601).
 *
 * Pins three properties that are easy to regress with a copy-pasted job:
 *
 *  1. No job on the self-hosted container runner restores/saves the pnpm store
 *     through setup-node's `cache: 'pnpm'` (a ~574 MB GitHub-cache round trip
 *     per job; it stalled at "Received 0 of 574215594" and held the only
 *     runner slot).
 *  2. Every such job that runs `pnpm install` mounts the runner host's
 *     persistent store dir and points pnpm's store-dir at the mount.
 *  3. ci.yml has workflow-level concurrency that cancels superseded
 *     PR/branch-dispatch runs and never cancels merge_group or main-push runs,
 *     and it still triggers on merge_group.
 *
 * And, for the Turborepo local cache (#2605):
 *
 *  4. Every container job that runs turbo (directly, or through the root
 *     `build` / `lint` / `typecheck` scripts, which are wired through
 *     `turbo run`) mounts the runner host's turbo cache dir and points
 *     TURBO_CACHE_DIR at it.
 *  5. No workflow declares TURBO_TOKEN / TURBO_TEAM (local cache only, no
 *     Vercel remote cache).
 *  6. turbo.json exists with build and typecheck (and lint) pipelines that
 *     declare their dependsOn/outputs, keep `.next/cache` out of turbo's
 *     outputs, and never cache the coverage-producing test task.
 *  7. The root scripts really go through `turbo run`, and the Test job (the
 *     one that feeds SonarCloud) still runs plain `vitest` via `test:coverage`.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import YAML from 'yaml';
import { runInNewContext } from 'node:vm';

const WORKFLOWS_DIR = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));

const HOST_STORE_DIR = '/srv/ci/pnpm-store';
const MOUNT_PATH = '/pnpm-store';

function loadWorkflow(file) {
  return YAML.parse(readFileSync(join(WORKFLOWS_DIR, file), 'utf8'));
}

function allWorkflows() {
  return readdirSync(WORKFLOWS_DIR)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .map((file) => ({ file, workflow: loadWorkflow(file) }));
}

/** Every job that runs on imajin-self-hosted inside a container. */
function containerJobs() {
  const out = [];
  for (const { file, workflow } of allWorkflows()) {
    for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
      const runsOn = [job['runs-on']].flat();
      if (runsOn.includes('imajin-self-hosted') && job.container) {
        out.push({ label: `${file}#${id}`, job });
      }
    }
  }
  return out;
}

function steps(job) {
  return job.steps ?? [];
}

function runsPnpmInstall(job) {
  return steps(job).some((s) => typeof s.run === 'string' && /\bpnpm install\b/.test(s.run));
}

describe('self-hosted container jobs (pnpm store, #2601)', () => {
  const jobs = containerJobs();

  it('finds the container jobs it is supposed to guard', () => {
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs.filter(({ job }) => runsPnpmInstall(job)).length).toBeGreaterThan(0);
  });

  it.each(jobs.map((j) => [j.label, j.job]))(
    '%s does not use setup-node `cache: pnpm`',
    (_label, job) => {
      for (const step of steps(job)) {
        expect(step.with?.cache, `step "${step.name ?? step.uses}"`).not.toBe('pnpm');
      }
    },
  );

  const installers = jobs.filter(({ job }) => runsPnpmInstall(job));

  it.each(installers.map((j) => [j.label, j.job]))(
    '%s mounts the host pnpm store and points pnpm at it',
    (_label, job) => {
      expect(job.container.volumes).toContain(`${HOST_STORE_DIR}:${MOUNT_PATH}`);
      expect(job.env?.npm_config_store_dir).toBe(MOUNT_PATH);
    },
  );

  it.each(installers.map((j) => [j.label, j.job]))(
    '%s keeps the frozen-lockfile install',
    (_label, job) => {
      const installs = steps(job).filter(
        (s) => typeof s.run === 'string' && /\bpnpm install\b/.test(s.run),
      );
      for (const s of installs) {
        expect(s.run).toContain('--frozen-lockfile');
      }
    },
  );
});

// ── Turborepo local cache (#2605) ───────────────────────────────────────────

const HOST_TURBO_DIR = '/srv/ci/turbo-cache';
const TURBO_MOUNT_PATH = '/turbo-cache';
const ROOT_DIR = fileURLToPath(new URL('../../', import.meta.url));

const rootPackage = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));

/** Root scripts that are wired through `turbo run`. */
function turboRootScripts() {
  return Object.entries(rootPackage.scripts)
    .filter(([, cmd]) => /\bturbo run\b/.test(cmd))
    .map(([name]) => name);
}

/** True when a step invokes turbo, directly or via a turbo-wired root script. */
function runsTurbo(job) {
  const wired = turboRootScripts();
  return steps(job).some((s) => {
    if (typeof s.run !== 'string') return false;
    if (/\bturbo\b/.test(s.run)) return true;
    return wired.some((name) => new RegExp(`\\bpnpm (?:--silent )?(?:run )?${name}\\b`).test(s.run));
  });
}

/** turbo.json allows comments; strip whole-line `//` comments before parsing. */
function loadTurboJson() {
  const raw = readFileSync(join(ROOT_DIR, 'turbo.json'), 'utf8');
  return JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
}

describe('turbo local cache on the self-hosted container jobs (#2605)', () => {
  const turboJobs = containerJobs().filter(({ job }) => runsTurbo(job));

  it('wires build, lint and typecheck through turbo run', () => {
    expect(turboRootScripts()).toEqual(expect.arrayContaining(['build', 'lint', 'typecheck']));
  });

  it('finds the jobs that run turbo (lint-and-typecheck and build)', () => {
    const labels = turboJobs.map((j) => j.label);
    expect(labels).toContain('ci.yml#lint-and-typecheck');
    expect(labels).toContain('ci.yml#build');
  });

  it.each(turboJobs.map((j) => [j.label, j.job]))(
    '%s mounts the host turbo cache and points turbo at it',
    (_label, job) => {
      expect(job.container.volumes).toContain(`${HOST_TURBO_DIR}:${TURBO_MOUNT_PATH}`);
      expect(job.env?.TURBO_CACHE_DIR).toBe(TURBO_MOUNT_PATH);
    },
  );

  it.each(turboJobs.map((j) => [j.label, j.job]))(
    '%s keeps the pnpm store mount alongside the turbo mount',
    (_label, job) => {
      expect(job.container.volumes).toContain(`${HOST_STORE_DIR}:${MOUNT_PATH}`);
    },
  );

  it('does not run the coverage-producing Test job through turbo (Sonar coverage stays complete)', () => {
    const test = loadWorkflow('ci.yml').jobs['test-shards'];
    expect(runsTurbo(test)).toBe(false);
    expect(steps(test).some((s) => s.run?.startsWith('pnpm --silent test:agent --coverage --reporter=blob --shard='))).toBe(true);
    expect(rootPackage.scripts['test:agent']).not.toMatch(/\bturbo\b/);
    expect(rootPackage.scripts['test:coverage']).not.toMatch(/\bturbo\b/);
    expect(rootPackage.scripts.test).not.toMatch(/\bturbo\b/);
  });

  it('persists the per-app Next.js build cache around the Build step', () => {
    const names = steps(loadWorkflow('ci.yml').jobs.build).map((s) => s.name);
    const restore = names.indexOf('Restore Next.js build cache');
    const build = names.indexOf('Build');
    const save = names.indexOf('Save Next.js build cache');
    expect(restore).toBeGreaterThanOrEqual(0);
    expect(restore).toBeLessThan(build);
    expect(save).toBeGreaterThan(build);
  });
});

describe('no remote turbo cache (#2605)', () => {
  it.each(allWorkflows().map((w) => [w.file, w.workflow]))(
    '%s declares no TURBO_TOKEN / TURBO_TEAM',
    (file) => {
      const text = readFileSync(join(WORKFLOWS_DIR, file), 'utf8');
      expect(text).not.toMatch(/TURBO_TOKEN/);
      expect(text).not.toMatch(/TURBO_TEAM/);
    },
  );

  it('has no workflow-level env in ci.yml pointing turbo at a remote', () => {
    const ci = loadWorkflow('ci.yml');
    expect(Object.keys(ci.env ?? {}).filter((k) => k.startsWith('TURBO_'))).toEqual([]);
  });
});

describe('turbo.json pipelines (#2605)', () => {
  const turbo = loadTurboJson();

  it('exists with build, typecheck and lint pipelines', () => {
    expect(Object.keys(turbo.tasks)).toEqual(expect.arrayContaining(['build', 'typecheck', 'lint']));
  });

  it('makes build and typecheck wait for their dependencies\' builds', () => {
    expect(turbo.tasks.build.dependsOn).toContain('^build');
    expect(turbo.tasks.typecheck.dependsOn).toContain('^build');
  });

  it('caches build output, but never .next/cache', () => {
    const outputs = turbo.tasks.build.outputs;
    expect(outputs).toEqual(expect.arrayContaining(['dist/**', '.next/**', '!.next/cache/**']));
    expect(outputs).not.toContain('.next/cache/**');
  });

  it('declares explicit inputs for build and lint', () => {
    expect(turbo.tasks.build.inputs).toContain('$TURBO_DEFAULT$');
    expect(turbo.tasks.lint.inputs).toContain('$TURBO_DEFAULT$');
    expect(turbo.tasks.lint.inputs).toContain('$TURBO_ROOT$/eslint.config.mjs');
  });

  it('hashes the shared tsconfig into every task', () => {
    expect(turbo.globalDependencies).toContain('tsconfig.base.json');
  });

  it('never caches the coverage-producing test tasks', () => {
    expect(turbo.tasks['//#test'].cache).toBe(false);
    expect(turbo.tasks['//#test:coverage'].cache).toBe(false);
  });

  it('has no remote-cache configuration', () => {
    expect(turbo.remoteCache).toBeUndefined();
  });

  it('adds the kernel\'s repo-root docs to its build inputs', () => {
    const raw = readFileSync(join(ROOT_DIR, 'apps/kernel/turbo.json'), 'utf8');
    const kernel = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
    expect(kernel.extends).toEqual(['//']);
    expect(kernel.tasks.build.inputs).toEqual(
      expect.arrayContaining(['$TURBO_DEFAULT$', '$TURBO_ROOT$/docs/**']),
    );
  });

  it('declares turbo as a root devDependency', () => {
    expect(rootPackage.devDependencies.turbo).toBeDefined();
  });
});

// These workflow expressions use the shared Actions/JavaScript subset:
// property access, string equality, && and ||. Evaluate the actual YAML, not
// a second implementation of its grouping policy.
function concurrencyFor(file, github) {
  const concurrency = loadWorkflow(file).concurrency;
  const evaluate = (expression) => runInNewContext(expression, { github }, { timeout: 100 });
  return {
    group: concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_match, expression) => evaluate(expression)),
    cancel: evaluate(concurrency['cancel-in-progress'].slice(3, -2)),
  };
}

function event(eventName, branch = 'ci/3451-concurrency', number = 3455) {
  return {
    event_name: eventName,
    head_ref: eventName === 'pull_request' ? branch : '',
    ref_name: eventName === 'pull_request' ? `${number}/merge` : branch,
    ref: eventName === 'pull_request' ? `refs/pull/${number}/merge` : `refs/heads/${branch}`,
    ref_type: 'branch',
    event: { pull_request: { number: eventName === 'pull_request' ? number : undefined } },
  };
}

describe('ci.yml concurrency (#2601, #3451)', () => {
  const ci = loadWorkflow('ci.yml');

  it('still triggers on merge_group', () => {
    expect(Object.keys(ci.on)).toContain('merge_group');
  });

  it('shares a cancellable branch group for PR and dispatch events in either order', () => {
    const pr = concurrencyFor('ci.yml', event('pull_request'));
    const dispatch = concurrencyFor('ci.yml', event('workflow_dispatch'));
    expect(pr).toEqual({ group: 'ci-branch-ci/3451-concurrency', cancel: true });
    expect(dispatch).toEqual(pr);
    expect(concurrencyFor('ci.yml', event('pull_request', 'another-branch')).group).not.toBe(pr.group);
    expect(concurrencyFor('ci.yml', event('workflow_dispatch', 'another-branch')).group).not.toBe(pr.group);
  });

  it.each(['synchronize', 'reopened'])('cancels the older PR run on %s', (action) => {
    const previous = event('pull_request');
    const next = { ...event('pull_request'), event: { ...previous.event, action } };
    expect(concurrencyFor('ci.yml', next)).toEqual(concurrencyFor('ci.yml', previous));
    expect(concurrencyFor('ci.yml', next).cancel).toBe(true);
  });

  it.each(['push', 'merge_group'])('isolates and never cancels %s, even for a matching branch name', (name) => {
    const branch = name === 'push' ? 'main' : 'gh-readonly-queue/main/pr-3455-abc';
    const protectedRun = concurrencyFor('ci.yml', event(name, branch));
    expect(protectedRun.cancel).toBe(false);
    for (const other of ['pull_request', 'workflow_dispatch']) {
      expect(concurrencyFor('ci.yml', event(other, branch)).group).not.toBe(protectedRun.group);
    }
    expect(concurrencyFor('ci.yml', event(name, `${branch}-other`)).group).not.toBe(protectedRun.group);
  });

  it('keeps queue and push groups distinct even when their refs match', () => {
    expect(concurrencyFor('ci.yml', event('push', 'main')).group)
      .not.toBe(concurrencyFor('ci.yml', event('merge_group', 'main')).group);
  });

  it('does not cancel dispatches on main or tags', () => {
    expect(concurrencyFor('ci.yml', event('workflow_dispatch', 'main')).cancel).toBe(false);
    const tag = { ...event('workflow_dispatch', 'v1'), ref: 'refs/tags/v1', ref_type: 'tag' };
    expect(concurrencyFor('ci.yml', tag).cancel).toBe(false);
  });

  it('still cancels PRs whose head branch is named main', () => {
    expect(concurrencyFor('ci.yml', event('pull_request', 'main')).cancel).toBe(true);
  });

  it('documents branch sharing and the protected merge-group contract above concurrency', () => {
    const comment = readFileSync(join(WORKFLOWS_DIR, 'ci.yml'), 'utf8').split('\nconcurrency:')[0];
    for (const term of ['workflow_dispatch', 'github.head_ref', 'github.ref_name', 'never cancelled (#2928)']) {
      expect(comment).toContain(term);
    }
  });
});

describe('auxiliary PR concurrency (#3451)', () => {
  const files = ['vault-ssh-dry-run.yml', 'check-migrations.yml'];

  it.each(files)('%s cancels an older event on the same PR, not a different PR', (file) => {
    const older = event('pull_request');
    const newer = { ...older, event: { ...older.event, action: 'reopened' } };
    const current = concurrencyFor(file, older);
    expect(current.cancel).toBe(true);
    expect(concurrencyFor(file, newer)).toEqual(current);
    expect(concurrencyFor(file, event('pull_request', 'another', 3456)).group).not.toBe(current.group);
  });

  it.each(files)('%s does not cancel non-PR runs or group them with PRs', (file) => {
    const pr = concurrencyFor(file, event('pull_request'));
    for (const name of ['push', 'workflow_dispatch']) {
      const other = concurrencyFor(file, event(name, 'main'));
      expect(other.cancel).toBe(false);
      expect(other.group).not.toBe(pr.group);
    }
  });

  it('preserves the auxiliary workflows existing triggers', () => {
    expect(Object.keys(loadWorkflow(files[0]).on)).toEqual(['pull_request', 'workflow_dispatch']);
    expect(Object.keys(loadWorkflow(files[1]).on)).toEqual(['pull_request', 'push']);
  });

  it('keeps the three workflows in independent concurrency groups', () => {
    const groups = ['ci.yml', ...files].map((file) => concurrencyFor(file, event('pull_request')).group);
    expect(new Set(groups).size).toBe(3);
  });
});
