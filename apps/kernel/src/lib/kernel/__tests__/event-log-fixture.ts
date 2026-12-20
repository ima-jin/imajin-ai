import type { EventLogAdapter } from '../event-log-adapter';

export const eventAdapter: EventLogAdapter = {
  id: 'fixture.v1', tool: 'read_record', eventsPath: ['events'],
  idPath: ['id'], typePath: ['type'], timestampPath: ['time'],
  hashPaths: [['body']],
  typeMap: { 'source.created': 'document.created', 'source.updated': 'document.updated' },
};
export const sourceEvent = (id: string) => ({
  id, type: 'source.created', time: '2026-12-18T00:00:00.000Z',
  author: 'source-author', body: { text: `private business text ${id}` },
});
