import { uuid, text, timestamp, boolean, index, unique, pgSchema, varchar, check, integer, jsonb } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const wwwSchema = pgSchema('www');

/** Private alpha intake; operator triage/deletion retains a separate signed audit. */
export const alphaSubmissions = wwwSchema.table('alpha_submissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 120 }).notNull(),
  email: varchar('email', { length: 254 }).notNull(),
  company: varchar('company', { length: 200 }).notNull(),
  intent: varchar('intent', { length: 16 }).$type<'tester' | 'integrator' | 'partner' | 'demo'>().notNull(),
  purpose: varchar('purpose', { length: 1000 }).notNull(),
  status: varchar('status', { length: 20 }).$type<'ok' | 'suspected_spam'>().notNull().default('ok'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('alpha_submissions_intent_check', sql`${table.intent} IN ('tester', 'integrator', 'partner', 'demo')`),
  check('alpha_submissions_status_check', sql`${table.status} IN ('ok', 'suspected_spam')`),
  index('idx_alpha_submissions_created').on(table.createdAt, table.id),
  index('idx_alpha_submissions_intent_created').on(table.intent, table.createdAt, table.id),
  index('idx_alpha_submissions_status_created').on(table.status, table.createdAt, table.id),
]);

export const formBurstBuckets = wwwSchema.table('form_burst_buckets', {
  key: varchar('key', { length: 80 }).primaryKey(),
  attempts: integer('attempts').notNull().default(1),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
});

export const publicFormSubmissions = wwwSchema.table('public_form_submissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  scope: varchar('scope', { length: 40 }).notNull(),
  status: varchar('status', { length: 20 }).$type<'ok' | 'suspected_spam'>().notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('public_form_submissions_status_check', sql`${table.status} IN ('ok', 'suspected_spam')`),
]);

/**
 * Contacts - email addresses for updates/notifications
 */
export const contacts = wwwSchema.table('contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull(),
  source: text('source').notNull().default('register'),  // 'register' | 'article' | 'manual'
  isVerified: boolean('is_verified').notNull().default(false),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
  emailIdx: index('idx_www_contacts_email').on(table.email),
  uniqueEmail: unique('uniq_www_contacts_email').on(table.email),
}));

/**
 * Mailing Lists - different notification streams
 */
export const mailingLists = wwwSchema.table('mailing_lists', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  isActive: boolean('is_active').notNull().default(true),
  ownerDid: text('owner_did'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
  slugIdx: index('idx_www_mailing_lists_slug').on(table.slug),
  uniqueSlug: unique('uniq_www_mailing_lists_slug').on(table.slug),
}));

/**
 * Subscriptions - link contacts to lists
 */
export const subscriptions = wwwSchema.table('subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  contactId: uuid('contact_id').notNull().references(() => contacts.id, { onDelete: 'cascade' }),
  mailingListId: uuid('mailing_list_id').notNull().references(() => mailingLists.id, { onDelete: 'cascade' }),
  status: text('status').notNull().default('subscribed'),  // 'subscribed' | 'unsubscribed'
  subscribedAt: timestamp('subscribed_at', { withTimezone: true }).defaultNow(),
  unsubscribedAt: timestamp('unsubscribed_at', { withTimezone: true }),
}, (table) => ({
  contactIdx: index('idx_www_subscriptions_contact').on(table.contactId),
  listIdx: index('idx_www_subscriptions_list').on(table.mailingListId),
  uniqueSub: unique('uniq_www_subscription').on(table.contactId, table.mailingListId),
}));

/**
 * Bug Reports - internal bug tracking
 */
export const bugReports = wwwSchema.table('bug_reports', {
  id: text('id').primaryKey(),
  reporterDid: text('reporter_did').notNull(),
  reporterName: text('reporter_name'),
  reporterEmail: text('reporter_email'),
  type: text('type').notNull().default('bug'),
  description: text('description').notNull(),
  screenshotUrl: text('screenshot_url'),
  pageUrl: text('page_url'),
  userAgent: text('user_agent'),
  viewport: text('viewport'),
  status: text('status').notNull().default('new'),
  // Generic issue-tracker reference (#2184) — replaces the vendor-named
  // github_issue_number/github_issue_url columns (see 0152/0153 migrations).
  // `tracker` names which system (e.g. 'github'); `externalRef` is a
  // human-readable id (e.g. "ima-jin/imajin-ai#2183"); `externalUrl` links to it.
  tracker: text('tracker'),
  externalRef: text('external_ref'),
  externalUrl: text('external_url'),
  adminNotes: text('admin_notes'),
  duplicateOf: text('duplicate_of'),
  reviewedBy: text('reviewed_by'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  reporterIdx: index('idx_bug_reports_reporter').on(table.reporterDid),
  statusIdx: index('idx_bug_reports_status').on(table.status),
  trackerIdx: index('idx_bug_reports_tracker').on(table.tracker),
}));

// Types
export type BugReport = typeof bugReports.$inferSelect;
export type NewBugReport = typeof bugReports.$inferInsert;
export type Contact = typeof contacts.$inferSelect;
export type NewContact = typeof contacts.$inferInsert;
export type MailingList = typeof mailingLists.$inferSelect;
export type Subscription = typeof subscriptions.$inferSelect;
