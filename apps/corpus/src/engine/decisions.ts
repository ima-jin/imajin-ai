import { createHash } from 'node:crypto';
import type { DecisionRecord, ThreadDocument } from './types';

interface EvidenceLocation {
  key: string;
  body: string;
  author: string;
  created: string;
  permalink: string;
}

function subjectKey(subject: string): string {
  return subject.toLowerCase().replaceAll(/\([^()]*\)/g, '').replaceAll(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function validDate(text: string): string | undefined {
  const date = [...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].at(-1)?.[0];
  if (!date) return undefined;
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : undefined;
}

/** Only explicit, line-anchored cards count; examples, quotes and ordinary prose do not. */
function decisionBlocks(body: string): string[] {
  const blocks: string[] = [];
  let fence: string | undefined;
  let current: string[] | undefined;
  for (const line of body.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.[0];
    if (marker) {
      fence = fence === marker ? undefined : marker;
      current = undefined;
      continue;
    }
    if (fence) continue;
    const content = line.replace(/^\s*(?:#{1,6}\s+|[-*]\s+)?(?:\*\*)?/, '').replace(/\*\*(?=\s|$)/g, '');
    if (/^(?:DECISION(?:\s+ruled)?(?:\s|[·:])|ruled\s+(?:[·:]|[a-z]\s+[·(]))/i.test(content)) {
      current = [line];
      blocks.push(line);
    } else if (current && line.trim() && !/^\s*(?:#|>|---)/.test(line)) {
      current.push(line);
      blocks[blocks.length - 1] = current.join('\n');
    } else {
      current = undefined;
    }
  }
  return blocks;
}

function decisionParts(rest: string, ruled: boolean): { subject: string; choice: string } | undefined {
  const parts = rest.split('·').map(part => part.trim());
  const inline = /^([a-z])\s+\([^)]+\)\s+[—–]\s+(\S.*)$/i.exec(rest);
  if (ruled && inline) {
    return { subject: inline[2], choice: `${inline[1]} — ${inline[2]}` };
  }
  // A card needs both a subject and a question, not a casual DECISION mention.
  if (parts.length < 2 || !parts[0].trim() || !parts[1].trim()) return undefined;
  // "DECISION ruled c · subject · choice" and "ruled · subject · c — choice".
  if (ruled && /^[a-z]$/i.test(parts[0]) && parts.length > 2) {
    return { subject: parts[1].trim(), choice: `${parts[0]} — ${parts.slice(2).join(' · ')}` };
  }
  return { subject: parts[0].trim(), choice: parts.slice(1).join(' · ').trim() };
}

function rulingAuthor(text: string): string | undefined {
  const segments = text.split(/[—–·(\n]/).reverse();
  for (const segment of segments) {
    const dateIndex = segment.search(/\b\d{4}-\d{2}-\d{2}\b/);
    if (dateIndex >= 0) return segment.slice(0, dateIndex).trim() || undefined;
  }
  return undefined;
}

function parseBlock(quote: string, location: EvidenceLocation, id: string, sourceDid: string): DecisionRecord | undefined {
  const text = quote.replace(/^\s*(?:#{1,6}\s+|[-*]\s+)?/, '').replaceAll('**', '').trim();
  const ruled = /^(?:DECISION\s+)?ruled\b/i.test(text);
  const prefix = ruled ? /^(?:DECISION\s+)?ruled\s*[·:]?\s*/i : /^DECISION\s*[·:]\s*/;
  if (!prefix.test(text)) return undefined;
  const parts = decisionParts(text.replace(prefix, ''), ruled);
  if (!parts) return undefined;
  const date = ruled ? validDate(text) ?? location.created.slice(0, 10) : location.created.slice(0, 10);
  return {
    id, kind: 'decision', subject: parts.subject, status: ruled ? 'ruled' : 'open', date,
    author: ruled ? rulingAuthor(text) ?? location.author : location.author,
    quote, permalink: location.permalink, sourceDid,
    ...(ruled ? { choice: parts.choice } : { question: parts.choice }),
  };
}

function matchesSubject(card: DecisionRecord, ruling: DecisionRecord): boolean {
  const cardKey = subjectKey(card.subject);
  const rulingKey = subjectKey(ruling.subject);
  // Inline rulings sometimes repeat the subject then describe the action.
  return cardKey === rulingKey || (cardKey.includes(' ') && rulingKey.startsWith(`${cardKey} `));
}

/** Parse one issue/PR only: subject links can never cross its source or thread boundary. */
export function extractDecisions(document: ThreadDocument, sourceDid: string): DecisionRecord[] {
  if (document.sourceType !== 'github' || !document.url || !['issue', 'pr', 'discussion'].includes(document.type)) return [];
  const locations: EvidenceLocation[] = [{
    key: 'body', body: document.body, author: document.author, created: document.created, permalink: document.url,
  }, ...document.comments.flatMap(comment => comment.url ? [{
    key: comment.id ?? comment.url, body: comment.body, author: comment.author,
    created: comment.created, permalink: comment.url,
  }] : [])];
  const records = locations.flatMap(location => decisionBlocks(location.body).flatMap((quote, index) => {
    const id = `decision:${document.id}:${location.key}:${index}`;
    const record = parseBlock(quote, location, id, sourceDid);
    return record ? [record] : [];
  }));
  const cards = records.filter(record => record.status === 'open');
  for (const ruling of records.filter(record => record.status === 'ruled')) {
    const matches = cards.filter(card => matchesSubject(card, ruling));
    // Ambiguous subjects must not silently link to the wrong card.
    if (matches.length !== 1) continue;
    const card = matches[0];
    ruling.cardId = card.id;
    ruling.cardPermalink = card.permalink;
    if (ruling.date >= card.date) {
      card.status = 'ruled';
      card.date = ruling.date;
      card.choice = ruling.choice;
    }
  }
  return records;
}

/**
 * Use existing thread storage/FTS/owner transfer and signed ingestion batches.
 * Content-addressed revisions retain old evidence; SQL exposes only the parent
 * thread's current revision. Public decision IDs stay stable across edits.
 */
export function projectDecisions(document: ThreadDocument, sourceDid: string): ThreadDocument[] {
  if (document.sourceType !== 'github' || !['issue', 'pr', 'discussion'].includes(document.type)) return [document];
  const revision = createHash('sha256').update(JSON.stringify({
    body: document.body, comments: document.comments, updated: document.updated, url: document.url,
  })).digest('hex');
  const parent = { ...document, meta: { ...document.meta, decisionRevision: revision } };
  return [parent, ...extractDecisions(document, sourceDid).map(decision => ({
    source: document.source, sourceType: document.sourceType,
    id: `${decision.id}:${revision}`, type: 'decision', title: decision.subject,
    state: decision.status === 'open' ? 'open' as const : 'closed' as const,
    labels: document.labels, author: decision.author, created: decision.date,
    updated: document.updated, linkedRefs: [document.url!], body: decision.quote,
    comments: [], url: decision.permalink,
    meta: { decision, decisionParent: document.id, decisionRevision: revision },
  }))];
}

/** `t` must be the live threads alias. No decision history row is deleted. */
export const ACTIVE_DECISION_SQL = `(t.thread_type != 'decision' OR EXISTS (
  SELECT 1 FROM threads parent WHERE parent.source = t.source
    AND parent.doc_id = json_extract(t.meta_json, '$.decisionParent')
    AND json_extract(parent.meta_json, '$.decisionRevision') = json_extract(t.meta_json, '$.decisionRevision')
))`;
