import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePublishParams, formatAsGithubOutput } from '../resolve-publish-params.mjs';
import YAML from 'yaml';

const SCRIPT = fileURLToPath(new URL('../resolve-publish-params.mjs', import.meta.url));

const workflow = (name) => YAML.parse(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8'));
const publishWorkflow = workflow('publish-packages.yml');
const ALL_PACKAGES = publishWorkflow.env.ALL_PACKAGES;
const SDK_PACKAGES = publishWorkflow.env.SDK_PACKAGES;
const releaseInputs = workflow('deploy-prod.yml').jobs['publish-npm'].with;
const TAG_REF = 'refs/tags/packages-v0.8.14';

describe('resolvePublishParams', () => {
  it('a packages-v* tag push always publishes exactly the SDK packages, GitHub Packages only, never a dry run', () => {
    const result = resolvePublishParams({
      eventName: 'push',
      ref: TAG_REF,
      inputPackage: undefined,
      inputRegistries: undefined,
      inputDryRun: undefined,
      allPackages: ALL_PACKAGES,
      sdkPackages: SDK_PACKAGES,
    });

    expect(result).toEqual({ list: SDK_PACKAGES, doNpmjs: false, doGhp: true, dryRun: false });
  });

  it.each([
    ['push', 'refs/tags/v0.9.2'],
    ['workflow_dispatch', 'refs/heads/main'],
  ])('a release call from deploy-prod.yml (%s) publishes ALL_PACKAGES to both registries', (eventName, ref) => {
    // Inside a reusable workflow github.event_name/github.ref are the CALLER's,
    // so deploy-prod.yml's call arrives with its release event and real inputs.
    const result = resolvePublishParams({
      eventName,
      ref,
      inputPackage: releaseInputs.package,
      inputRegistries: releaseInputs.registries,
      inputDryRun: 'false',
      allPackages: ALL_PACKAGES,
      sdkPackages: SDK_PACKAGES,
    });

    expect(releaseInputs.package).toBe('all');
    expect(releaseInputs.registries).toBe('both');
    expect(result).toEqual({ list: ALL_PACKAGES, doNpmjs: true, doGhp: true, dryRun: false });
    expect(formatAsGithubOutput(result)).toEqual([
      `list=${ALL_PACKAGES}`, 'do_npmjs=true', 'do_ghp=true', 'dry_run=false',
    ]);
  });

  it('defaults input-driven publication to both registries when the registry input is absent', () => {
    expect(resolvePublishParams({
      eventName: 'workflow_call', inputPackage: 'all', allPackages: ALL_PACKAGES,
    })).toEqual({ list: ALL_PACKAGES, doNpmjs: true, doGhp: true, dryRun: false });
  });

  it.each([
    ['a push on a branch', 'push', 'refs/heads/main'],
    ['a tag push that is not packages-v*', 'push', 'refs/tags/v0.8.14'],
    ['a dispatch', 'workflow_dispatch', 'refs/heads/main'],
    ['a push with no ref', 'push', undefined],
  ])('%s with no package input is an error, never a guessed package set', (_label, eventName, ref) => {
    expect(() =>
      resolvePublishParams({
        eventName,
        ref,
        inputPackage: '',
        inputRegistries: '',
        inputDryRun: '',
        allPackages: ALL_PACKAGES,
        sdkPackages: SDK_PACKAGES,
      }),
    ).toThrow(/No publish package given/);
  });

  it('workflow_dispatch with package=all expands to the full package list', () => {
    const result = resolvePublishParams({
      eventName: 'workflow_dispatch',
      inputPackage: 'all',
      inputRegistries: 'both',
      inputDryRun: 'false',
      allPackages: ALL_PACKAGES,
      sdkPackages: SDK_PACKAGES,
    });

    expect(result.list).toBe(ALL_PACKAGES);
  });

  it('workflow_dispatch with a single package publishes only that package', () => {
    const result = resolvePublishParams({
      eventName: 'workflow_dispatch',
      inputPackage: 'fair',
      inputRegistries: 'both',
      inputDryRun: 'false',
      allPackages: ALL_PACKAGES,
      sdkPackages: SDK_PACKAGES,
    });

    expect(result.list).toBe('fair');
  });

  it.each([
    ['both', true, true],
    ['npmjs', true, false],
    ['github-packages', false, true],
  ])('registries=%s -> doNpmjs=%s, doGhp=%s', (registries, doNpmjs, doGhp) => {
    const result = resolvePublishParams({
      eventName: 'workflow_dispatch',
      inputPackage: 'ui',
      inputRegistries: registries,
      inputDryRun: 'false',
      allPackages: ALL_PACKAGES,
      sdkPackages: SDK_PACKAGES,
    });

    expect(result.doNpmjs).toBe(doNpmjs);
    expect(result.doGhp).toBe(doGhp);
  });

  it('passes dry_run through for workflow_dispatch', () => {
    const dryRunTrue = resolvePublishParams({
      eventName: 'workflow_dispatch',
      inputPackage: 'ui',
      inputRegistries: 'both',
      inputDryRun: 'true',
      allPackages: ALL_PACKAGES,
      sdkPackages: SDK_PACKAGES,
    });
    const dryRunFalse = resolvePublishParams({
      eventName: 'workflow_dispatch',
      inputPackage: 'ui',
      inputRegistries: 'both',
      inputDryRun: 'false',
      allPackages: ALL_PACKAGES,
      sdkPackages: SDK_PACKAGES,
    });

    expect(dryRunTrue.dryRun).toBe(true);
    expect(dryRunFalse.dryRun).toBe(false);
  });

  it('a packages-v* tag push never reads NPM_TOKEN (do_npmjs is always false)', () => {
    // Regression guard for #1982: the tag path must stay GitHub-Packages-only
    // no matter what the (irrelevant, workflow_dispatch-only) inputs carry
    // over from a prior run's env.
    const result = resolvePublishParams({
      eventName: 'push',
      ref: TAG_REF,
      inputPackage: 'all',
      inputRegistries: 'npmjs',
      inputDryRun: 'true',
      allPackages: ALL_PACKAGES,
      sdkPackages: SDK_PACKAGES,
    });

    expect(result.doNpmjs).toBe(false);
    expect(result.doGhp).toBe(true);
    expect(result.dryRun).toBe(false);
  });
});

describe('formatAsGithubOutput', () => {
  it('formats resolved params as key=value lines', () => {
    const lines = formatAsGithubOutput({ list: 'auth config', doNpmjs: false, doGhp: true, dryRun: false });
    expect(lines).toEqual(['list=auth config', 'do_npmjs=false', 'do_ghp=true', 'dry_run=false']);
  });
});

describe('resolve-publish-params script (end-to-end)', () => {
  function runScript(env) {
    return execFileSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules'), ...env },
    });
  }

  it('appends GITHUB_OUTPUT-style lines to $GITHUB_OUTPUT when set, for a tag push', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resolve-publish-params-'));
    const outputFile = join(dir, 'github_output');

    runScript({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: TAG_REF,
      ALL_PACKAGES,
      SDK_PACKAGES,
      GITHUB_OUTPUT: outputFile,
    });

    const written = readFileSync(outputFile, 'utf8');
    expect(written).toBe(`list=${SDK_PACKAGES}\ndo_npmjs=false\ndo_ghp=true\ndry_run=false\n`);
  });

  it('resolves a single-package workflow_dispatch end-to-end', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resolve-publish-params-'));
    const outputFile = join(dir, 'github_output');

    runScript({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_PACKAGE: 'cid',
      INPUT_REGISTRIES: 'github-packages',
      INPUT_DRY_RUN: 'true',
      ALL_PACKAGES,
      SDK_PACKAGES,
      GITHUB_OUTPUT: outputFile,
    });

    expect(readFileSync(outputFile, 'utf8')).toBe('list=cid\ndo_npmjs=false\ndo_ghp=true\ndry_run=true\n');
  });
});
