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
  it('records the ruled open-ingestion decision and keeps expected failures explicit without filtering the suite', () => {
    const docs = readFileSync(new URL('../../docs/relay-dfos-peer-admission.md', import.meta.url), 'utf8');
    expect(docs).toContain('DECISION ruled a — Ryan, 2026-12-19.');
    expect(docs).toContain("the operation's own JWS signature verifies");
    expect(docs).toContain('`ingestion: open`');
    const expected = JSON.parse(readFileSync(new URL('../relay-conformance-expected.json', import.meta.url), 'utf8'));
    expect(expected.issue).toBe(3689);
    expect(expected.tests).toHaveLength(27);
    expect(new Set(expected.tests).size).toBe(27);
    expect(expected.tests.every(name => /^Test[A-Za-z0-9]+$/.test(name))).toBe(true);
    expect(run.run).toContain('go test -v -count=1 ./...');
    expect(run.run).not.toContain('-skip');
    expect(run.run).not.toContain('-run');
    expect(run.run).toContain('exit "$SUITE_STATUS"');
  });

  it('pins the release commit/toolchain and runs automatically only after a successful main dev deploy', () => {
    const clone = job.steps.find(step => step.name === 'Clone DFOS repo').run;
    expect(clone).toContain('fetch --depth 1 origin 0d09b39c3079b7c9f25f0845fd6c2a63db9a67cd');
    expect(clone).toContain('checkout --detach FETCH_HEAD');
    expect(job.steps.find(step => step.name === 'Set up Go').with['go-version']).toBe('1.26');
    expect(workflow.on.workflow_run).toEqual({ workflows: ['Deploy to Dev'], types: ['completed'], branches: ['main'] });
    expect(job.if).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(run['working-directory']).toBe('dfos/packages/relay-conformance');
    const transport = job.steps.find(step => step.name === 'Start mounted relay transport');
    expect(transport.env.CONFORMANCE_TARGET_URL).toContain('https://dev-registry.imajin.ai/relay');
    expect(transport.run).toContain('node scripts/relay-conformance-proxy.mjs');
    expect(transport.run).toContain('>> "$GITHUB_ENV"');
    expect(run.env).toBeUndefined();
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
        FIXTURE_STATUS: String(goStatus), RELAY_URL: 'https://dev-registry.imajin.ai/relay',
        GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: join(directory, 'outputs.txt') },
    });
    expect(result.status).toBe(status);
    expect(readFileSync(summary, 'utf8')).toContain(count);
    expect(readFileSync(join(directory, 'outputs.txt'), 'utf8')).toContain(`go exit ${goStatus}`);
    if (output.includes('--- FAIL:')) expect(readFileSync(summary, 'utf8')).toContain('TestIndex');
  });

  it('notifies on red including setup failure, with least privilege and the job summary', async () => {
    const notify = workflow.jobs['notify-failure'];
    expect(workflow.on.schedule).toEqual([{ cron: '0 8 * * 1' }]);
    expect(notify.needs).toBe('conformance');
    expect(notify.if).toBe("always() && needs.conformance.result == 'failure'");
    expect(notify.permissions).toEqual({ issues: 'write' });
    expect(job.permissions).not.toHaveProperty('issues');
    expect(notify.container).toBeUndefined();
    expect(job.outputs.summary).toBe('${{ steps.suite.outputs.summary }}');
    expect(run.id).toBe('suite');
    const step = notify.steps[0];
    expect(step.env.CONFORMANCE_SUMMARY).toBe('${{ needs.conformance.outputs.summary }}');
    for (const summary of ['DFOS 0.55.0: 1/116 passed (115 failed).', '']) {
      const calls = [];
      const execute = new Function('github', 'context', 'process', `return (async () => { ${step.with.script} })();`);
      await execute({ rest: { issues: { createComment: async value => calls.push(value) } } }, {
        repo: { owner: 'ima-jin', repo: 'imajin-ai' }, serverUrl: 'https://github.com', runId: 123,
      }, { env: { CONFORMANCE_SUMMARY: summary } });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ owner: 'ima-jin', repo: 'imajin-ai', issue_number: 3689 });
      expect(calls[0].body).toContain(summary || 'initialization/setup logs');
      expect(calls[0].body).toContain('https://github.com/ima-jin/imajin-ai/actions/runs/123');
      expect(calls[0].body).toContain('@imajin-jin');
    }
  });
});
