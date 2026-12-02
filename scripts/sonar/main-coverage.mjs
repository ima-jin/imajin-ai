// Only runs on protected main. Reuse the merged PR's full-suite LCOV as data;
// never run artifact code or take a report from an unrelated successful build.
export async function mainCoverage({ github, context, core }) {
  if (context.eventName !== 'push' || context.ref !== 'refs/heads/main' ||
      context.payload.deleted || !/^[a-f0-9]{40}$/.test(context.sha)) {
    throw new Error('Expected a non-deletion main push with a full SHA');
  }
  const repository = `${context.repo.owner}/${context.repo.repo}`;
  const prs = await github.paginate(github.rest.repos.listPullRequestsAssociatedWithCommit, {
    ...context.repo, commit_sha: context.sha, per_page: 100,
  });
  const matches = prs.filter((pr) => pr.merged_at && pr.merge_commit_sha === context.sha &&
    pr.base.ref === 'main' && pr.base.repo.full_name === repository);
  if (matches.length !== 1) throw new Error('Expected exactly one merged main PR for this push');
  const pr = matches[0];
  const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
    ...context.repo, workflow_id: 'ci.yml', head_sha: pr.head.sha,
    event: 'pull_request', status: 'success', per_page: 100,
  });
  const run = runs.find((candidate) =>
    candidate.path === '.github/workflows/ci.yml' &&
    candidate.repository.full_name === repository &&
    candidate.head_repository?.full_name === pr.head.repo.full_name &&
    candidate.head_sha === pr.head.sha && candidate.event === 'pull_request' &&
    candidate.status === 'completed' && candidate.conclusion === 'success');
  if (!run) throw new Error('No successful PR CI for the merged head');
  const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
    ...context.repo, run_id: run.id, per_page: 100,
  });
  const coverage = artifacts.filter((artifact) => artifact.name === 'coverage-lcov' &&
    !artifact.expired && artifact.size_in_bytes > 0);
  if (coverage.length !== 1) throw new Error('Missing, expired or ambiguous merged PR coverage');
  core.setOutput('run_id', String(run.id));
  core.info(`Main ${context.sha}: coverage from PR #${pr.number}, CI run ${run.id}, head ${pr.head.sha}`);
}
