import { createHash } from 'node:crypto';
import { canonicalize } from '@imajin/auth';
import { z } from 'zod';
import { ExternalMcpError } from './external-mcp-policy';

const name = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
const path = z.array(name).min(1).max(16)
  .refine(parts => !parts.some(part => ['__proto__', 'prototype', 'constructor'].includes(part)));

/** Supplied by a connector adapter, not inferred from a provider name or event body. */
export const eventLogAdapter = z.object({
  id: name,
  tool: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/),
  eventsPath: path,
  idPath: path,
  typePath: path,
  timestampPath: path,
  hashPaths: z.array(path).min(1).max(64)
    .refine(paths => new Set(paths.map(parts => canonicalize(parts))).size === paths.length),
  typeMap: z.record(name, name).refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 256),
  pagination: z.object({ nextCursorPath: path, cursorArgument: name }).strict().optional(),
}).strict();
export type EventLogAdapter = z.infer<typeof eventLogAdapter>;
export interface ObservedEvent {
  sourceEventId: string;
  sourceEventType: string;
  eventType: string;
  sourceTimestamp: string;
  contentHash: string;
}
export const eventLogHash = (value: unknown) => createHash('sha256').update(canonicalize(value)).digest('hex');
const unavailable = () => new ExternalMcpError(502, 'Invalid or incomplete event-log snapshot');

function atPath(value: unknown, parts: string[]): unknown {
  for (const part of parts) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}
function metadata(event: unknown, adapter: EventLogAdapter): ObservedEvent {
  const sourceEventId = z.string().min(1).max(256).safeParse(atPath(event, adapter.idPath));
  const sourceEventType = name.safeParse(atPath(event, adapter.typePath));
  const timestamp = z.string().datetime({ offset: true }).safeParse(atPath(event, adapter.timestampPath));
  if (!sourceEventId.success || !sourceEventType.success || !timestamp.success) throw unavailable();
  const eventType = Object.hasOwn(adapter.typeMap, sourceEventType.data) ? adapter.typeMap[sourceEventType.data] : undefined;
  if (!eventType) throw unavailable();
  const selected = adapter.hashPaths.map(parts => atPath(event, parts));
  if (selected.some(value => value === undefined)) throw unavailable();
  return {
    sourceEventId: sourceEventId.data, sourceEventType: sourceEventType.data, eventType,
    sourceTimestamp: new Date(timestamp.data).toISOString(), contentHash: eventLogHash(selected),
  };
}
function nextCursor(result: Record<string, unknown>, adapter: EventLogAdapter, cursors: Set<string>, count: number) {
  const next = adapter.pagination ? atPath(result, adapter.pagination.nextCursorPath) : undefined;
  if (next === undefined || next === null || next === '') return undefined;
  if (typeof next !== 'string' || next.length > 1024 || cursors.has(next) || !count) throw unavailable();
  cursors.add(next);
  return next;
}

/** Always replay from the beginning, oldest first. Partial/failed pages never imply deletion. */
export async function readEventLogSnapshot(
  adapter: EventLogAdapter, call: (args: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<ObservedEvent[]> {
  const events: ObservedEvent[] = [];
  const cursors = new Set<string>();
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await call(cursor && adapter.pagination ? { [adapter.pagination.cursorArgument]: cursor } : {});
    if (result.isError) throw unavailable();
    const raw = atPath(result, adapter.eventsPath);
    if (!Array.isArray(raw) || raw.length + events.length > 10_000) throw unavailable();
    for (const event of raw) {
      const observed = metadata(event, adapter);
      if (ids.has(observed.sourceEventId)) throw unavailable();
      ids.add(observed.sourceEventId);
      events.push(observed);
    }
    cursor = nextCursor(result, adapter, cursors, raw.length);
    if (!cursor) return events;
  }
  throw unavailable();
}

/** Original witnessed history is immutable; a mismatch is evidence, never an update. */
export function eventLogDivergence(previous: ObservedEvent[], current: ObservedEvent[]) {
  const index = previous.findIndex((event, offset) => eventLogHash(event) !== eventLogHash(current[offset] ?? null));
  if (index < 0) return null;
  return {
    kind: current[index] ? 'changed' : 'missing',
    sourceEventId: previous[index].sourceEventId,
    expectedHash: eventLogHash(previous[index]),
    observedHash: eventLogHash(current[index] ?? null),
    snapshotHash: eventLogHash(current),
  };
}
