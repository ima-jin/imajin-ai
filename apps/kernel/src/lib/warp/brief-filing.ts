import { getOrCreateSystemFolder, type FolderExecutor } from '@/src/lib/media/folders';

export interface BriefNamingContext {
  title?: string;
  runId?: string;
}

/** Only explicit repo/issue references become labels; missing parts stay absent. */
export function briefProject(context: BriefNamingContext): { repo?: string; issue?: string } {
  const title = context.title?.trim().replace(/^#+ /, '') ?? '';
  const reference = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\/)?([A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}) #([1-9][0-9]*)\b/.exec(title);
  if (reference) return { repo: reference[1].toLowerCase(), issue: reference[2] };
  const url = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,99})\/issues\/([1-9][0-9]*)\b/.exec(title);
  if (url) return { repo: url[1].toLowerCase(), issue: url[2] };
  const repo = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,99})$/.exec(title);
  if (repo) return { repo: repo[1].toLowerCase() };
  return { issue: /^#([1-9][0-9]*)\b/.exec(title)?.[1] };
}

/** Prefer explicit repo references, then issue-only references; never infer a repo from generic prose. */
export function briefNamingContext(text: string, context: BriefNamingContext = {}): BriefNamingContext {
  const lines = text.split('\n');
  const heading = lines.find(line => line.startsWith('# '));
  const issue = lines.find(line => line.startsWith('Issue: https://github.com/'));
  const titles = [context.title, heading?.slice(2), issue?.slice('Issue: '.length)];
  const title = titles.find(value => briefProject({ title: value }).repo)
    ?? titles.find(value => briefProject({ title: value }).issue)
    ?? context.title;
  return { ...context, title };
}

export function briefFilename(hash: string, date: Date, context: BriefNamingContext = {}): string {
  const { repo, issue } = briefProject(context);
  const run = context.runId && /^[A-Za-z0-9_-]+$/.test(context.runId) ? context.runId.slice(0, 8) : hash.slice(0, 8);
  return ['warp-brief', repo, issue, date.toISOString().slice(0, 10), run].filter(Boolean).join('-') + '.txt';
}

/** The same media tree is used by dispatch and the legacy backfill. */
export async function getBriefFolder(ownerDid: string, context: BriefNamingContext, tx: FolderExecutor): Promise<string> {
  const root = await getOrCreateSystemFolder(ownerDid, '.briefs', '📁', { tx });
  const project = await getOrCreateSystemFolder(ownerDid, 'project', '📁', { parentId: root, tx });
  return getOrCreateSystemFolder(ownerDid, briefProject(context).repo ?? '_unsorted', '📁', { parentId: project, tx });
}
