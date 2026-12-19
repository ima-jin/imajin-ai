import { describe, expect, it } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../../.github/workflows/relay-conformance.yml', import.meta.url), 'utf8'));
const job = workflow.jobs.conformance;
const run = job.steps.find(step => step.name === 'Run conformance tests');

describe('DFOS 0.55.0 post-deploy conformance contract', () => {
  it('pins the release commit/toolchain and runs automatically only after a successful main dev deploy', () => {
    const clone = job.steps.find(step => step.name === 'Clone DFOS repo').run;
    expect(clone).toContain('fetch --depth 1 origin 0d09b39c3079b7c9f25f0845fd6c2a63db9a67cd');
    expect(clone).toContain('checkout --detach FETCH_HEAD');
    expect(job.steps.find(step => step.name === 'Set up Go').with['go-version']).toBe('1.26');
    expect(workflow.on.workflow_run).toEqual({ workflows: ['Deploy to Dev'], types: ['completed'], branches: ['main'] });
    expect(job.if).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(run['working-directory']).toBe('dfos/packages/relay-conformance');
    expect(run.env.RELAY_URL).toContain('https://dev-registry.imajin.ai/relay');
  });

  it.each([
    ['--- PASS: TestRead (0.00s)\n--- PASS: TestIndex (0.00s)', 0, 0, '2/2'],
    ['--- PASS: TestRead (0.00s)\n--- FAIL: TestIndex (0.00s)', 1, 1, '1/2'],
    ['build failed', 1, 1, '0/0'],
    ['--- PASS: TestRead (0.00s)\npanic: later failure', 1, 1, '1/1'],
  ])('records the count and fails honestly for %s', (output, goStatus, status, count) => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-conformance-'));
    writeFileSync(join(directory, 'go'), '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_OUTPUT"\nexit "$FIXTURE_STATUS"\n', { mode: 0o755 });
    const summary = join(directory, 'summary.txt');
    const result = spawnSync('sh', ['-e', '-c', run.run], {
      cwd: directory, encoding: 'utf8',
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, FIXTURE_OUTPUT: output,
        FIXTURE_STATUS: String(goStatus), RELAY_URL: 'https://dev-registry.imajin.ai/relay', GITHUB_STEP_SUMMARY: summary },
    });
    expect(result.status).toBe(status);
    expect(readFileSync(summary, 'utf8')).toContain(count);
    if (output.includes('--- FAIL:')) expect(readFileSync(summary, 'utf8')).toContain('TestIndex');
  });
});
