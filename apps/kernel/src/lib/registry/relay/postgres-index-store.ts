import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type {
  IndexReadStore, IndexWriteStore, IndexRowBatch, IndexCursor,
  IndexRecencyOrder,
} from '@metalabel/dfos-web-relay';
import { relayIndexRows as rows, relayIndexMemberships as members, relayIndexCursor } from '@/src/db/schemas/relay-index';
import { relayPublicCredentials as credentials } from '@/src/db/schemas/relay';

type Query<K extends keyof IndexReadStore> = Parameters<IndexReadStore[K]>[0];
type Result<K extends keyof IndexReadStore> = Awaited<ReturnType<IndexReadStore[K]>>;
type IndexOrder = NonNullable<Query<'queryIndexIdentities'>['order']>;
type IndexOrderedCursor = NonNullable<Query<'queryIndexIdentities'>['orderedAfter']>;
type IndexCredentialQueryRow = Result<'queryIndexCredentials'>[number];
type Page = {
  after?: string;
  order?: IndexOrder | IndexRecencyOrder;
  orderedAfter?: IndexOrderedCursor;
  limit: number;
};

// Field names are internal constants, never request text. Literal paths let
// PostgreSQL use the migration's expression indexes with prepared statements.
const fields = {
  did: sql`${rows.row}->>'did'`,
  contentId: sql`${rows.row}->>'contentId'`,
  creatorDID: sql`${rows.row}->>'creatorDID'`,
  docSchema: sql`${rows.row}->>'docSchema'`,
  currentDocumentCID: sql`${rows.row}->>'currentDocumentCID'`,
  publicRead: sql`${rows.row}->>'publicRead'`,
  isDeleted: sql`${rows.row}->>'isDeleted'`,
  title: sql`${rows.row}->>'title'`,
  role: sql`${rows.row}->>'role'`,
  cid: sql`${rows.row}->>'cid'`,
  signerDID: sql`${rows.row}->>'signerDID'`,
  witnessDID: sql`${rows.row}->>'witnessDID'`,
  relation: sql`${rows.row}->>'relation'`,
  kind: sql`${rows.row}->>'kind'`,
  chainId: sql`${rows.row}->>'chainId'`,
};
const times = {
  'genesisAt.desc': sql`${rows.row}->>'genesisAt'`,
  'headAt.desc': sql`${rows.row}->>'headAt'`,
  'createdAt.desc': sql`${rows.row}->>'createdAt'`,
  'ingestedAt.desc': sql`${rows.row}->>'ingestedAt'`,
};
const field = (name: keyof typeof fields): SQL => fields[name];
const bytewise = (value: SQL): SQL => sql`${value} COLLATE "C"`;
const matches = (name: keyof typeof fields, value: unknown): SQL | undefined =>
  value === undefined ? undefined : sql`${rows.row} @> ${JSON.stringify({ [name]: value })}::jsonb`;
const publicProfile = sql`coalesce((${rows.row}->'profile'->>'publicRead')::boolean, false)`;
const contains = (value: SQL, search: string): SQL =>
  sql`strpos(lower(${value}), lower(${search})) > 0`;

function pageOrder(key: SQL, q: Page, timestamp?: SQL) {
  const lexicalKey = bytewise(key);
  if (!q.order) {
    return { gate: q.after === undefined ? undefined : sql`${lexicalKey} > ${q.after}`, order: [lexicalKey] };
  }
  const time = bytewise(timestamp ?? times[q.order]);
  const after = q.orderedAfter;
  return {
    gate: after && sql`(${time} < ${after.timestamp} OR (${time} = ${after.timestamp} AND ${lexicalKey} > ${after.key}))`,
    order: [sql`${time} DESC`, lexicalKey],
  };
}

function membership(kind: string, subject: SQL, value: string): SQL {
  return sql`EXISTS (SELECT 1 FROM ${members} WHERE ${members.kind} = ${kind}
    AND ${members.subject} = ${subject} AND ${members.value} = ${value})`;
}

function projectionRows(batch: IndexRowBatch) {
  return [
    ...(batch.identities ?? []).map((row) => ({ kind: 'identity', key: row.did, row })),
    ...(batch.content ?? []).map((row) => ({ kind: 'content', key: row.contentId, row })),
    ...(batch.artifacts ?? []).map((row) => ({ kind: 'artifact', key: row.cid, row })),
    ...(batch.countersignatures ?? []).map((row) => ({ kind: 'countersignature', key: row.cid, row })),
    ...(batch.operations ?? []).map((row) => ({ kind: 'operation', key: row.cid, row })),
  ];
}

function membershipRows(batch: IndexRowBatch) {
  return [
    ...(batch.identityKeys ?? []).map((row) => ({
      kind: 'identity-key', subject: row.did, value: row.publicKeyMultibase, keyId: row.keyId,
    })),
    ...(batch.operationSignerKeys ?? []).map((row) => ({
      kind: 'operation-key', subject: row.cid, value: row.publicKeyMultibase, keyId: '',
    })),
    ...(batch.contentSigners ?? []).map((row) => ({
      kind: 'content-signer', subject: row.contentId, value: row.did, keyId: '',
    })),
  ];
}

/** SQL filters and keysets, never a whole-corpus load into application memory. */
export class PostgresIndexStore implements IndexReadStore, IndexWriteStore {
  constructor(protected readonly db: PostgresJsDatabase<Record<string, unknown>>) {}

  private async page<T>(kind: string, q: Page, filters: (SQL | undefined)[] = []): Promise<T[]> {
    const paging = pageOrder(sql`${rows.key}`, q);
    const result = await this.db.select({ row: rows.row }).from(rows)
      .where(and(eq(rows.kind, kind), eq(rows.active, true), ...filters, paging.gate))
      .orderBy(...paging.order).limit(q.limit);
    return result.map((entry) => entry.row as T);
  }

  queryIndexIdentities(q: Query<'queryIndexIdentities'>): Promise<Result<'queryIndexIdentities'>> {
    return this.page('identity', q, [
      matches('did', q.did),
      q.key === undefined ? undefined : membership('identity-key', sql`${rows.key}`, q.key),
      q.hasPublicProfile === undefined ? undefined : sql`${publicProfile} = ${q.hasPublicProfile}`,
      q.nameContains ? and(publicProfile, contains(sql`${rows.row}->'profile'->>'name'`, q.nameContains)) : undefined,
    ]);
  }

  queryIndexContent(q: Query<'queryIndexContent'>): Promise<Result<'queryIndexContent'>> {
    return this.page('content', q, [
      matches('contentId', q.contentId), matches('creatorDID', q.creator),
      matches('docSchema', q.docSchema), matches('currentDocumentCID', q.documentCID),
      matches('publicRead', q.publicRead), matches('isDeleted', q.isDeleted),
      q.signer === undefined ? undefined : membership('content-signer', sql`${rows.key}`, q.signer),
      q.titleContains === undefined ? undefined : and(matches('publicRead', true), contains(field('title'), q.titleContains)),
    ]);
  }

  async queryIndexCredits(q: Query<'queryIndexCredits'>): Promise<Result<'queryIndexCredits'>> {
    const after = q.after;
    const result = await this.db.select({ row: rows.row }).from(rows).where(and(
      eq(rows.kind, 'credit'), eq(rows.active, true),
      matches('did', q.did), matches('contentId', q.contentId), matches('role', q.role),
      after && sql`(${rows.key} COLLATE "C" > ${after.contentId}
        OR (${rows.key} = ${after.contentId} AND ${rows.position} > ${after.position}))`,
    )).orderBy(sql`${rows.key} COLLATE "C"`, rows.position).limit(q.limit);
    return result.map((entry) => entry.row as Result<'queryIndexCredits'>[number]);
  }

  queryIndexArtifacts(q: Query<'queryIndexArtifacts'>): Promise<Result<'queryIndexArtifacts'>> {
    return this.page('artifact', q, [matches('cid', q.cid), matches('signerDID', q.signer), matches('docSchema', q.docSchema)]);
  }

  async queryIndexCountersignatures(q: Query<'queryIndexCountersignatures'>): Promise<Result<'queryIndexCountersignatures'>> {
    const result = await this.page<Result<'queryIndexCountersignatures'>[number] & { witnessDID: string }>(
      'countersignature', q, [matches('witnessDID', q.witness), matches('relation', q.relation)],
    );
    return result.map(({ witnessDID: _witness, ...row }) => row);
  }

  async queryIndexCredentials(q: Query<'queryIndexCredentials'>): Promise<Result<'queryIndexCredentials'>> {
    const timestamp = q.order === 'createdAt.desc' ? credentials.signedCreatedAt : credentials.ingestedAt;
    const paging = pageOrder(sql`${credentials.cid}`, q, sql`${timestamp}`);
    // Resource filtering deliberately takes precedence over action, matching
    // the pinned upstream reference store (both still compose with issuer).
    const resource = q.resource;
    let attenuation: SQL | undefined;
    if (resource !== undefined) {
      attenuation = sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${credentials.att}) a
        WHERE a->>'resource' = ${resource}
        OR (${resource.startsWith('chain:')} AND a->>'resource' = 'chain:*'))`;
    } else if (q.action !== undefined) {
      attenuation = sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${credentials.att}) a WHERE a->>'action' = ${q.action})`;
    }
    const result = await this.db.select().from(credentials).where(and(
      sql`${credentials.revokedBy} IS NULL`,
      q.issuer === undefined ? undefined : eq(credentials.issuerDid, q.issuer),
      attenuation, paging.gate,
    )).orderBy(...paging.order).limit(q.limit);
    return result.map((row): IndexCredentialQueryRow => ({
      cid: row.cid, issuerDID: row.issuerDid!, aud: '*',
      att: (row.att as IndexCredentialQueryRow['att']).map(({ resource, action }) => ({ resource, action })),
      exp: row.exp!, jwsToken: row.jwsToken!, createdAt: row.signedCreatedAt, ingestedAt: row.ingestedAt,
    }));
  }

  queryIndexOperations(q: Query<'queryIndexOperations'>): Promise<Result<'queryIndexOperations'>> {
    return this.page('operation', q, [
      matches('kind', q.kind), matches('chainId', q.chainId),
      q.signerKey === undefined ? undefined : membership('operation-key', sql`${rows.key}`, q.signerKey),
    ]);
  }

  async getIndexIdentityDIDsByProfileAnchor(contentId: string): Promise<string[]> {
    const result = await this.db.select({ key: rows.key }).from(rows)
      .where(and(eq(rows.kind, 'identity'), sql`${rows.row}->'profile'->>'anchor' = ${contentId}`));
    return result.map((row) => row.key);
  }

  async getIndexContentIdsByDocumentCID(documentCID: string): Promise<string[]> {
    const result = await this.db.select({ key: rows.key }).from(rows)
      .where(and(eq(rows.kind, 'content'), sql`${field('currentDocumentCID')} = ${documentCID}`));
    return result.map((row) => row.key);
  }

  async applyIndexRows(batch: IndexRowBatch): Promise<void> {
    await this.db.transaction(async (tx) => {
      const put = async (kind: string, key: string, row: unknown, position = 0) => {
        await tx.insert(rows).values({ kind, key, row, position, active: true }).onConflictDoUpdate({
          target: [rows.kind, rows.key, rows.position], set: { row, active: true },
        });
      };
      for (const { kind, key, row } of projectionRows(batch)) await put(kind, key, row);
      for (const entry of batch.credits ?? []) {
        // A projection of the signed public head, not a new authority or grant.
        // Hide superseded positions; retain all authoritative source history.
        await tx.update(rows).set({ active: false }).where(and(eq(rows.kind, 'credit'), eq(rows.key, entry.contentId)));
        for (const row of entry.rows) await put('credit', entry.contentId, row, row.position);
      }
      for (const link of membershipRows(batch)) await tx.insert(members).values(link).onConflictDoNothing();
    });
  }

  async getIndexCursor(): Promise<IndexCursor | undefined> {
    const result = await this.db.select().from(relayIndexCursor).where(eq(relayIndexCursor.id, 'singleton'));
    return result[0]?.cursor;
  }

  async setIndexCursor(cursor: IndexCursor): Promise<void> {
    await this.db.insert(relayIndexCursor).values({ id: 'singleton', cursor })
      .onConflictDoUpdate({ target: relayIndexCursor.id, set: { cursor } });
  }
}
