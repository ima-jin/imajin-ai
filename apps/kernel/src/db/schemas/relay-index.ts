import { boolean, integer, jsonb, primaryKey, text } from 'drizzle-orm/pg-core';
import type { IndexCursor } from '@metalabel/dfos-web-relay';
import { relaySchema } from './relay';

// Rebuildable hints only; authoritative chains, operations and grants remain
// in the existing relay tables. JSON preserves the upstream wire row verbatim.
export const relayIndexRows = relaySchema.table('relay_index_rows', {
  kind: text('kind').notNull(),
  key: text('key').notNull(),
  position: integer('position').default(0).notNull(),
  row: jsonb('row').notNull(),
  active: boolean('active').default(true).notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.kind, table.key, table.position] }),
}));

export const relayIndexMemberships = relaySchema.table('relay_index_memberships', {
  kind: text('kind').notNull(),
  subject: text('subject').notNull(),
  value: text('value').notNull(),
  keyId: text('key_id').default('').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.kind, table.subject, table.value, table.keyId] }),
}));

export const relayIndexCursor = relaySchema.table('relay_index_cursor', {
  id: text('id').primaryKey().default('singleton'),
  cursor: jsonb('cursor').$type<IndexCursor>().notNull(),
});
