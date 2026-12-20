import { expect, it, vi } from 'vitest';
import { eventLogAdapter, eventLogDivergence, eventLogHash, readEventLogSnapshot } from '../event-log-adapter';
import { eventAdapter, sourceEvent } from './event-log-fixture';

it('lets adapters select the event mapping and hash material without retaining business content', async () => {
  const source = sourceEvent('one');
  const [first] = await readEventLogSnapshot(eventAdapter, async () => ({ events: [source] }));
  expect(first).toEqual({
    sourceEventId: 'one', sourceEventType: 'source.created', eventType: 'document.created',
    sourceTimestamp: source.time, contentHash: eventLogHash([source.body]),
  });
  const [other] = await readEventLogSnapshot({
    ...eventAdapter, hashPaths: [['id']], typeMap: { 'source.created': 'different.type' },
  }, async () => ({ events: [{ ...source, author: 'another', body: {} }] }));
  expect(other.eventType).toBe('different.type');
  expect(other.contentHash).toBe(eventLogHash(['one']));
  expect(JSON.stringify(first)).not.toContain(source.body.text);
});
it('canonicalizes object key order before hashing and distinguishes ordered hash selections', () => {
  expect(eventLogHash({ a: 1, b: 2 })).toBe(eventLogHash({ b: 2, a: 1 }));
  expect(eventLogHash(['a', 'b'])).not.toBe(eventLogHash(['b', 'a']));
});
it('collects all pages in source order and never persists cursors', async () => {
  const adapter = { ...eventAdapter, pagination: { nextCursorPath: ['next'], cursorArgument: 'after' } };
  const call = vi.fn().mockResolvedValueOnce({ events: [sourceEvent('one')], next: 'page-two' })
    .mockResolvedValueOnce({ events: [sourceEvent('two')], next: null });
  const snapshot = await readEventLogSnapshot(adapter, call);
  expect(snapshot.map(event => event.sourceEventId)).toEqual(['one', 'two']);
  expect(call.mock.calls).toEqual([[{}], [{ after: 'page-two' }]]);
  expect(JSON.stringify(snapshot)).not.toContain('page-two');
});
it.each([
  { id: '' }, { tool: 'bad tool' }, { eventsPath: [] }, { idPath: ['__proto__'] },
  { id: 'x'.repeat(129) }, { tool: 'x'.repeat(129) }, { eventsPath: [''] },
  { hashPaths: Array.from({ length: 65 }, (_, index) => [`field${index}`]) },
  { typePath: Array(17).fill('x') }, { timestampPath: ['constructor'] },
  { hashPaths: [] }, { hashPaths: [['body'], ['body']] },
  { typeMap: {} }, { typeMap: { event: 'business content with spaces' } },
  { typeMap: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`event${i}`, 'x'])) },
  { pagination: { nextCursorPath: [], cursorArgument: 'after' } },
  { pagination: { nextCursorPath: ['next'], cursorArgument: '' } },
  { pagination: { nextCursorPath: ['next'], cursorArgument: 'after', extra: true } },
  { extra: true },
])('refuses invalid adapter declarations %#', change => {
  expect(eventLogAdapter.safeParse({ ...eventAdapter, ...change }).success).toBe(false);
});
it.each([
  {}, { events: {} }, { isError: true, events: [] },
  { events: [{ ...sourceEvent('one'), id: '' }] },
  { events: [{ ...sourceEvent('one'), id: 42 }] },
  { events: [{ ...sourceEvent('one'), id: 'x'.repeat(257) }] },
  { events: [{ ...sourceEvent('one'), type: 'unknown' }] },
  { events: [{ ...sourceEvent('one'), type: 'bad type' }] },
  { events: [{ ...sourceEvent('one'), time: 'invalid' }] },
  { events: [{ ...sourceEvent('one'), body: undefined }] },
  { events: [sourceEvent('one'), sourceEvent('one')] },
  { events: Array.from({ length: 10_001 }, (_, i) => sourceEvent(String(i))) },
])('rejects malformed or incomplete snapshots without partial results %#', async result => {
  await expect(readEventLogSnapshot(eventAdapter, async () => result)).rejects.toThrow('snapshot');
});
it.each([42, {}, 'x'.repeat(1025)])('refuses invalid pagination cursors %#', async next => {
  await expect(readEventLogSnapshot({
    ...eventAdapter, pagination: { nextCursorPath: ['next'], cursorArgument: 'after' },
  }, async () => ({ events: [sourceEvent('one')], next }))).rejects.toThrow('snapshot');
});
it('refuses repeated cursors, empty continued pages, and over-budget pagination', async () => {
  const adapter = { ...eventAdapter, pagination: { nextCursorPath: ['next'], cursorArgument: 'after' } };
  let i = 0;
  await expect(readEventLogSnapshot(adapter, async () => ({
    events: [sourceEvent(String(i++))], next: 'same',
  }))).rejects.toThrow('snapshot');
  await expect(readEventLogSnapshot(adapter, async () => ({ events: [], next: 'more' }))).rejects.toThrow('snapshot');
  await expect(readEventLogSnapshot(adapter, async () => ({
    events: [sourceEvent(String(i++))], next: String(i),
  }))).rejects.toThrow('snapshot');
});
it('detects a completely deleted source and allows append-only extension of an empty or existing log', async () => {
  const previous = await readEventLogSnapshot(eventAdapter, async () => ({ events: [sourceEvent('one')] }));
  expect(eventLogDivergence(previous, [])).toMatchObject({ kind: 'missing', sourceEventId: 'one' });
  expect(eventLogDivergence([], previous)).toBeNull();
  expect(eventLogDivergence(previous, previous)).toBeNull();
});
