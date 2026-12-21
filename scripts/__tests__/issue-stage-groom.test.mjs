import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

const source = readFileSync(resolve(import.meta.dirname, '../../.github/workflows/issue-stage-groom.yml'), 'utf8');
const workflow = parse(source);
const job = workflow.jobs['stage-groom'];
const step = job.steps[0];
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const run = new AsyncFunction('github', 'context', step.with.script);

function fixture(names = [], snapshot = []) {
  const context = {
    repo: { owner: 'fixture-owner', repo: 'fixture-repo' },
    issue: { number: 42 },
    payload: { issue: { labels: snapshot.map(name => ({ name })) } },
  };
  const listLabelsOnIssue = vi.fn();
  const addLabels = vi.fn().mockResolvedValue({});
  const paginate = vi.fn().mockResolvedValue(names.map(name => ({ name })));
  return {
    context,
    github: { paginate, rest: { issues: { listLabelsOnIssue, addLabels } } },
    addLabels,
    paginate,
    listLabelsOnIssue,
  };
}

describe('opened issue stage default', () => {
  it('runs only for newly opened issues with only issues:write and no checkout or custom credential', () => {
    expect(workflow.on).toEqual({ issues: { types: ['opened'] } });
    expect(workflow.permissions).toEqual({ issues: 'write' });
    expect(Object.keys(workflow.jobs)).toEqual(['stage-groom']);
    expect(job.permissions).toBeUndefined();
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBe(5);
    expect(job.steps).toHaveLength(1);
    expect(step.uses).toBe('actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea');
    expect(Object.keys(step.with)).toEqual(['script']);
    expect(source).not.toMatch(/secrets\.|actions\/checkout|\$\{\{.*(?:title|body|login)/);
    expect(workflow.concurrency).toEqual({
      group: 'issue-stage-groom-${{ github.event.issue.number }}',
      'cancel-in-progress': false,
    });
  });

  it.each([
    { names: [] },
    { names: ['bug', 'owner:warp'] },
    { names: ['owner:jin', 'epic'] },
    { names: ['owner:ryan'] },
    { names: ['owner:operator'] },
  ])(
    'adds only groom without changing owners or milestones for labels $names',
    async ({ names }) => {
      const f = fixture(names);
      await run(f.github, f.context);
      expect(f.addLabels).toHaveBeenCalledOnce();
      expect(f.addLabels).toHaveBeenCalledWith({
        owner: 'fixture-owner', repo: 'fixture-repo', issue_number: 42, labels: ['stage:groom'],
      });
      expect(f.paginate).toHaveBeenCalledOnce();
      expect(f.paginate).toHaveBeenCalledWith(f.listLabelsOnIssue, {
        owner: 'fixture-owner', repo: 'fixture-repo', issue_number: 42, per_page: 100,
      });
    },
  );

  it.each(['groom', 'ready', 'proof', 'blocked', 'active', 'future-stage'])(
    'preserves stage:%s, including a groomed stage absent from the event snapshot',
    async stage => {
      const f = fixture(['owner:warp', `stage:${stage}`]);
      await run(f.github, f.context);
      expect(f.addLabels).not.toHaveBeenCalled();
    },
  );

  it('uses all current label pages rather than stale event labels', async () => {
    const f = fixture([...Array.from({ length: 100 }, (_, i) => `topic:${i}`), 'stage:ready']);
    await run(f.github, f.context);
    expect(f.paginate).toHaveBeenCalledOnce();
    expect(f.addLabels).not.toHaveBeenCalled();
  });

  it('is idempotent on repeated deliveries', async () => {
    const f = fixture();
    await run(f.github, f.context);
    f.paginate.mockResolvedValue([{ name: 'stage:groom' }]);
    await run(f.github, f.context);
    expect(f.addLabels).toHaveBeenCalledOnce();
  });

  it('does not confuse non-prefix labels with a stage', async () => {
    const f = fixture(['backstage:ready', 'stagecraft', 'owner:warp']);
    await run(f.github, f.context);
    expect(f.addLabels).toHaveBeenCalledOnce();
  });

  it('does not trust an outdated event stage when current labels are untriaged', async () => {
    const f = fixture([], ['stage:ready']);
    await run(f.github, f.context);
    expect(f.addLabels).toHaveBeenCalledOnce();
  });

  it('fails without writing when the label read is denied', async () => {
    const f = fixture();
    f.paginate.mockRejectedValue(new Error('403 forbidden'));
    await expect(run(f.github, f.context)).rejects.toThrow('403 forbidden');
    expect(f.addLabels).not.toHaveBeenCalled();
  });

  it('surfaces a denied label write instead of silently succeeding', async () => {
    const f = fixture();
    f.addLabels.mockRejectedValue(new Error('403 forbidden'));
    await expect(run(f.github, f.context)).rejects.toThrow('403 forbidden');
    expect(f.addLabels).toHaveBeenCalledOnce();
  });
});
