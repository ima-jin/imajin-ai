const MARKER = '<!-- schema-overlap-advisory -->';

/** One bot-owned comment, including a clean result to retire old warnings. */
export async function publishOverlapComment({ github, context, report }) {
  const issue = { ...context.repo, issue_number: context.issue.number };
  const comments = await github.paginate(github.rest.issues.listComments, issue);
  const existing = comments.find(comment => comment.user?.type === 'Bot' && comment.body?.startsWith(MARKER));
  // GitHub comments have a 65,536-character limit. Full output is in the step
  // summary even when an unusually large diff needs a bounded comment.
  const bounded = report.length > 55000
    ? `${report.slice(0, report.lastIndexOf('\n', 55000))}\n\nMore candidates in the workflow step summary.`
    : report;
  const body = `${MARKER}\n${bounded}\n\n[Full workflow output](https://github.com/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId})`;
  if (existing) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: existing.id, body });
  } else {
    await github.rest.issues.createComment({ ...issue, body });
  }
}
