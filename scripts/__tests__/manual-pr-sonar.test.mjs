import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';

const ci = YAML.parse(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const steps = ci.jobs.sonarcloud.steps;
const authenticate = steps.find((step) => step.id === 'manual-pr');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const execute = new AsyncFunction('github', 'context', 'core', 'process', authenticate.with.script);
const sha = 'a'.repeat(40);

async function run(requested = '3446', overrides = {}, contextOverrides = {}) {
  const pr = {
    state: 'open',
    head: { sha, ref: 'fix/3444-editor-header', repo: { full_name: 'ima-jin/imajin-ai' } },
    base: { ref: 'main', repo: { full_name: 'ima-jin/imajin-ai' } },
    ...overrides,
  };
  const get = vi.fn().mockResolvedValue({ data: pr });
  const setOutput = vi.fn();
  await execute(
    { rest: { pulls: { get } } },
    { repo: { owner: 'ima-jin', repo: 'imajin-ai' }, sha, ref: 'refs/heads/fix/3444-editor-header', ...contextOverrides },
    { setOutput },
    { env: { REQUESTED_PR: requested } },
  );
  return { get, setOutput };
}

describe('manual exact-head PR Sonar analysis', () => {
  it('leaves the fallback optional and does not run it for ordinary PR events', () => {
    expect(ci.on.workflow_dispatch.inputs.pull_request).toMatchObject({ required: false, type: 'string' });
    expect(authenticate.if).toBe("github.event_name == 'workflow_dispatch' && inputs.pull_request != ''");
    expect(steps.find((step) => step.name === 'SonarCloud Scan').with.args).toBe('${{ steps.manual-pr.outputs.args }}');
  });

  it('authenticates the API head and waits for the exact revision quality gate', async () => {
    const { get, setOutput } = await run();
    expect(get).toHaveBeenCalledWith({ owner: 'ima-jin', repo: 'imajin-ai', pull_number: 3446 });
    expect(setOutput).toHaveBeenCalledWith('args',
      `-Dsonar.pullrequest.key=3446 -Dsonar.pullrequest.branch=fix/3444-editor-header -Dsonar.pullrequest.base=main -Dsonar.scm.revision=${sha} -Dsonar.qualitygate.wait=true`);
  });

  it.each(['', '0', '-1', '3446\n-Dsonar.skip=true', '9007199254740992'])('rejects invalid input %j', async (input) => {
    await expect(run(input)).rejects.toThrow('Expected a positive PR number');
  });

  it.each([
    { state: 'closed' },
    { head: { sha: 'b'.repeat(40), ref: 'fix/3444-editor-header', repo: { full_name: 'ima-jin/imajin-ai' } } },
    { head: { sha, ref: 'fix/3444-editor-header', repo: { full_name: 'fork/imajin-ai' } } },
    { base: { ref: 'develop', repo: { full_name: 'ima-jin/imajin-ai' } } },
    { base: { ref: 'main', repo: { full_name: 'other/repo' } } },
  ])('rejects ineligible PR context %j', async (overrides) => {
    await expect(run('3446', overrides)).rejects.toThrow('PR must be open');
  });

  it('rejects a dispatch from another ref even if its SHA matches', async () => {
    await expect(run('3446', {}, { ref: 'refs/heads/main' })).rejects.toThrow('PR must be open');
  });

  it('rejects scanner-property interpolation in a branch name', async () => {
    const ref = 'fix/${env.SECRET}';
    await expect(run('3446', { head: { sha, ref, repo: { full_name: 'ima-jin/imajin-ai' } } },
      { ref: `refs/heads/${ref}` })).rejects.toThrow('Unsafe PR scan identifiers');
  });
});
