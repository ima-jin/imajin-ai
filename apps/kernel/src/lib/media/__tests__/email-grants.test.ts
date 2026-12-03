import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';

const memory = vi.hoisted(() => {
  type Row = Record<string, any>;
  const rows: Record<string, Row[]> = {};
  const table = (name: string) => new Proxy({ name }, {
    get: (target, key) => key === 'name' ? target.name : `${name}.${String(key)}`,
  });
  const tables = Object.fromEntries(['assets', 'invites', 'identities', 'attestations', 'credentials', 'claimStubIndex', 'settlements', 'accessLog', 'profiles']
    .map(name => [name, table(name)]));
  const matches = (condition: any, row: Row): boolean => !condition || condition(row);
  function queryRows(target: any, condition: any) {
    const found = () => structuredClone((rows[target.name] ?? []).filter(row => matches(condition, row)));
    return { limit: async (n: number) => found().slice(0, n), for: async () => found(), then: (fn: any) => Promise.resolve(found()).then(fn) };
  }
  function selectFrom(target: any) {
    return { where: (condition: any) => queryRows(target, condition) };
  }
  function insertRows(target: any, raw: Row | Row[]) {
    const values = (Array.isArray(raw) ? raw : [raw]).map(row => ({
      ...(target.name === 'claimStubIndex' ? { stubStatus: 'active' } : {}),
      ...(target.name === 'invites' ? { usedCount: 0 } : {}), ...row,
    }));
    (rows[target.name] ??= []).push(...values);
    return {
      returning: async () => structuredClone(values),
      onConflictDoNothing: async () => undefined,
      onConflictDoUpdate: async () => undefined,
      then: (fn: any) => Promise.resolve(undefined).then(fn),
    };
  }
  function insertInto(target: any) {
    return { values: (raw: Row | Row[]) => insertRows(target, raw) };
  }
  function updateRows(target: any, values: Row, condition: any) {
    const updated = (rows[target.name] ?? []).filter(row => matches(condition, row));
    updated.forEach(row => Object.assign(row, structuredClone(values)));
    return { returning: async () => structuredClone(updated), then: (fn: any) => Promise.resolve(undefined).then(fn) };
  }
  function updateTable(target: any) {
    return { set: (values: Row) => ({ where: (condition: any) => updateRows(target, values, condition) }) };
  }
  const execute = {
    execute: vi.fn().mockResolvedValue(undefined),
    select: vi.fn(() => ({ from: selectFrom })),
    insert: vi.fn(insertInto),
    update: vi.fn(updateTable),
  };
  const transaction = vi.fn(async (fn: any) => {
    const snapshot = structuredClone(rows);
    try { return await fn(execute); } catch (error) {
      for (const key of Object.keys(rows)) delete rows[key];
      Object.assign(rows, snapshot);
      throw error;
    }
  });
  return { rows, tables, db: { ...execute, transaction } };
});

const document = vi.hoisted(() => ({ content: '', save: vi.fn() }));
vi.mock('node:fs/promises', async original => ({
  ...await original<typeof import('node:fs/promises')>(),
  readFile: vi.fn(async () => document.content),
}));
vi.mock('../update-asset', () => ({
  withAssetContentLock: vi.fn(async (_did, action) => action(document.save)),
}));
vi.mock('@/src/db', () => ({ ...memory.tables, invitesInConnections: memory.tables.invites, db: memory.db }));
vi.mock('drizzle-orm', () => ({
  eq: (key: string, value: unknown) => (row: Record<string, unknown>) => row[key.split('.')[1]] === value,
  and: (...conditions: ((row: unknown) => boolean)[]) => (row: unknown) => conditions.every(condition => condition(row)),
  inArray: (key: string, values: unknown[]) => (row: Record<string, unknown>) => values.includes(row[key.split('.')[1]]),
  gte: (key: string, value: Date) => (row: Record<string, Date>) => row[key.split('.')[1]] >= value,
  sql: () => () => true,
}));
vi.mock('@imajin/auth', async importOriginal => ({
  ...await importOriginal<typeof import('@imajin/auth')>(),
  resolveDidForEmail: vi.fn().mockResolvedValue(null),
  requireAuth: vi.fn(),
  emitAttestation: vi.fn().mockResolvedValue({}),
}));
vi.mock('@imajin/bus', () => ({ publish: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/src/lib/auth/jwt', async original => ({
  ...await original<typeof import('@/src/lib/auth/jwt')>(),
  createSessionToken: vi.fn().mockResolvedValue('test-session'),
}));
vi.mock('@/src/lib/mail/send', () => ({ sendKernelEmail: vi.fn().mockResolvedValue({ success: true }) }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: vi.fn().mockResolvedValue('did:imajin:node') }));
vi.mock('@/src/lib/kernel/session', () => ({ getSessionFromCookies: vi.fn().mockResolvedValue(null) }));
vi.mock('@/src/lib/media/manifest-helpers', () => ({
  writeManifestToDisk: vi.fn().mockResolvedValue(undefined),
  updateManifestFlow: vi.fn(async (asset, manifest, _base, executor = memory.db) => {
    await executor.update(memory.tables.assets).set({ fairManifest: manifest }).where((row: any) => row.id === asset.id);
    return { signedManifest: manifest, dfosEventId: null };
  }),
}));
import { applyGrants } from '../apply-grants';
import { patchGrants } from '../routes/grants';
import { getRecipients } from '../routes/grants';
import { listAccessRecipients, changeAccessRecipients } from '../access-recipients';
import { reconcileClaimedRecipients } from '../claim-recipients';
import { recordDisclosedOpen, recordShareRead } from '../share-receipts';
import { recipientsFromContent } from '../frontmatter-recipients';
import { acceptMediaShare, mediaShareAvailable } from '../share-invite';
import { canReadAsset } from '../read-access';
import { authorizeAssetRead } from '../authorize-read';
import { isClaimPending, mintOrAccrueClaimableStub, verifyClaimantEmail } from '../../auth/claimable-stub';
import { prepareMechanicalAttestation } from '../../auth/emit-mechanical-attestation';
import { getSessionFromCookies } from '../../kernel/session';
import { canonicalize, crypto as authCrypto, requireAuth } from '@imajin/auth';
import { sendKernelEmail } from '../../mail/send';
import type { Asset, invites } from '@/src/db';
import { NextRequest } from 'next/server';
import { handleSettlement } from '../settle';
import { registerMediaClaim } from '../../auth/register-media-claim';
import { checkAssetReadAccess, serveAssetResponse } from '../serve-asset';
import { GET as readAsset } from '../../../../app/media/api/assets/[id]/route';
import { signReceipt, loadSigningKey, type FairManifestV11 } from '@imajin/fair';
import { POST as initiateSettlement } from '../../../../app/media/api/assets/[id]/settle/route';

const owner = 'did:imajin:owner';
const email = 'recipient@example.org';
const request = () => new Request('https://node.example/connections/api/invites/code/accept');
const share = (add: Parameters<typeof applyGrants>[2] = [{ email }], remove: Parameters<typeof applyGrants>[3] = [], did = owner) =>
  applyGrants('asset_letter', did, add, remove, 'https://node.example');
const getInvite = () => memory.rows.invites[0] as typeof invites.$inferSelect;
const getAsset = () => memory.rows.assets[0] as Asset;
const access = () => ({ ownerDid: owner, access: getAsset().fairManifest!.access as any });
const signupInput = () => ({
  inviteCode: getInvite().code, publicKey: randomBytes(32).toString('hex'),
  handle: 'recipient', name: 'Recipient', scope: 'actor', subtype: 'human',
});
async function registerRecipient() {
  await verifyClaimantEmail(email);
  vi.mocked(requireAuth).mockResolvedValue({ identity: { id: getInvite().toDid } } as never);
  const response = await registerMediaClaim(request(), signupInput());
  expect(response?.status).toBe(201);
}
async function claimRecipient(headers?: HeadersInit) {
  await registerRecipient();
  expect((await acceptMediaShare(new Request(request(), { headers }), getInvite())).status).toBe(200);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('AUTH_PRIVATE_KEY', randomBytes(32).toString('hex'));
  vi.stubEnv('CLAIMABLE_STUB_EMAIL_SECRET', randomBytes(32).toString('hex'));
  vi.stubEnv('CLAIMABLE_STUB_MIN_RESOLVE_MS', '0');
  vi.stubEnv('NEXT_PUBLIC_SERVICE_PREFIX', 'node.example/');
  for (const key of Object.keys(memory.rows)) delete memory.rows[key];
  for (const key of Object.keys(memory.tables)) memory.rows[key] = [];
  memory.rows.assets.push({
    id: 'asset_letter', ownerDid: owner, status: 'active', immutable: false,
    mimeType: 'text/markdown', filename: 'letter.md', metadata: { article: { title: 'A personal letter' } },
    fairManifest: { fair: '1.1', version: '1.1', access: { type: 'private' } },
    fairPath: null, createdAt: new Date(),
  });
  memory.rows.identities.push({ id: owner, name: 'Sender organization', handle: 'sender-org' });
  vi.mocked(getSessionFromCookies).mockResolvedValue(null);
  vi.mocked(requireAuth).mockResolvedValue({ error: 'Authentication required', status: 401 } as never);
  vi.mocked(sendKernelEmail).mockResolvedValue({ success: true } as never);
  document.content = '';
  document.save.mockImplementation(async input => {
    let recipients;
    if (!input.claimedRecipient) {
      const { syncRecipientsBeforeSave } = await import('../frontmatter-recipients');
      await syncRecipientsBeforeSave(getAsset(), input.content, input.authorizeRecipients, {
        ...input.recipientDelivery, onOutcome: outcome => { recipients = outcome; },
      });
    }
    document.content = input.content;
    return { ok: true, asset: getAsset(), recipients };
  });
});
afterEach(() => vi.unstubAllEnvs());

describe('email media grant lifecycle', () => {
  it.each(['text/markdown', 'audio/mpeg', 'application/pdf'])('does not cache authenticated %s bytes for a later sessionless visit', async mimeType => {
    const response = await serveAssetResponse(
      new NextRequest('https://node.example/media/api/assets/asset_letter'),
      { ...getAsset(), mimeType }, Buffer.from('---\ntitle: Private letter\n---\nPrivate body'),
      'trust-graph', {},
    );
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
  it('keeps public media cacheable', async () => {
    const response = await serveAssetResponse(
      new NextRequest('https://node.example/media/api/assets/asset_letter'),
      { ...getAsset(), mimeType: 'audio/mpeg' }, Buffer.from('Public fixture'), 'public', {},
    );
    expect(response.headers.get('cache-control')).toContain('public, max-age=');
  });
  it('rolls back key/profile binding if the claim attestation cannot be signed', async () => {
    await share();
    await verifyClaimantEmail(email);
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: getInvite().toDid } } as never);
    const before = structuredClone(memory.rows);
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    await expect(registerMediaClaim(request(), signupInput())).rejects.toThrow('AUTH_PRIVATE_KEY not set');
    expect(memory.rows).toEqual(before);
  });
  it('sessionless clicks cannot accept, disclose, activate or read as the unclaimed stub', async () => {
    await share();
    const before = structuredClone(memory.rows);
    const response = await acceptMediaShare(new Request(request(), { headers: { 'x-media-open-disclosure': 'v1' } }), getInvite());
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ redirectUrl: expect.stringContaining('mediaShare=true') });
    expect(memory.rows).toEqual(before);
    const denied = await readAsset(new NextRequest('https://node.example/media/api/assets/asset_letter'), {
      params: Promise.resolve({ id: 'asset_letter' }),
    });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ error: 'Authentication required' });
  });
  it.each([false, true])('existing accounts accept as the verified effective recipient (org=%s)', async org => {
    const did = 'did:imajin:existing';
    memory.rows.credentials.push({ did, type: 'email', value: email });
    await share();
    expect((await acceptMediaShare(request(), getInvite())).status).toBe(401);
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: org ? 'controller' : did, actingAs: org ? did : undefined } } as never);
    expect((await acceptMediaShare(request(), getInvite())).status).toBe(200);
    expect(requireAuth).toHaveBeenLastCalledWith(expect.any(Request), { sessionOnly: true, service: 'media' });
    expect(getInvite()).toMatchObject({ toDid: did, consumedBy: did });
    expect(memory.rows.claimStubIndex).toHaveLength(0);
    expect(await checkAssetReadAccess(new NextRequest('https://node.example/media/api/assets/asset_letter'), getAsset(), access().access)).toBeNull();
  });
  it.each([401, 403])('does not fall back to personal authority after canonical auth refusal (%s)', async status => {
    await share();
    vi.mocked(requireAuth).mockResolvedValue({ error: 'Denied', status } as never);
    expect((await acceptMediaShare(request(), getInvite())).status).toBe(status);
    expect(getInvite().status).toBe('pending');
  });
  it.each([
    { scope: 'business' }, { subtype: 'agent' }, { handle: '' }, { name: '' }, { publicKey: 'invalid' },
  ])('refuses incomplete signup fields: %j', async fields => {
    await share();
    await verifyClaimantEmail(email);
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: getInvite().toDid } } as never);
    const before = structuredClone(memory.rows);
    expect((await registerMediaClaim(request(), { ...signupInput(), ...fields }))?.status).toBe(400);
    expect(memory.rows).toEqual(before);
  });
  it.each(['sessionless', 'unverified', 'wrong-person', 'acting-org', 'acting-stub', 'delegated', 'expired-stub', 'expired-invite', 'revoked', 'handle-taken', 'key-taken', 'email-conflict', 'registered'] as const)(
    'refuses signup at the %s boundary without minting an identity', async boundary => {
      await share();
      const did = getInvite().toDid!;
      const input = signupInput();
      if (boundary !== 'unverified') await verifyClaimantEmail(email);
      vi.mocked(requireAuth).mockResolvedValue({ identity: {
        id: boundary === 'wrong-person' ? 'wrong' : did,
        actingAs: boundary === 'acting-org' ? 'org' : boundary === 'acting-stub' ? did : undefined,
        actingFor: boundary === 'delegated' ? did : undefined,
      } } as never);
      if (boundary === 'sessionless') vi.mocked(requireAuth).mockResolvedValue({ error: 'Not authenticated', status: 401 } as never);
      if (boundary === 'expired-stub') memory.rows.claimStubIndex[0].stubStatus = 'expired';
      if (boundary === 'expired-invite') memory.rows.invites[0].expiresAt = '2000-01-01';
      if (boundary === 'revoked') await share([], [{ email }]);
      if (boundary === 'handle-taken') memory.rows.identities.push({ id: 'other', handle: input.handle });
      if (boundary === 'key-taken') memory.rows.identities.push({ id: 'other', publicKey: input.publicKey });
      if (boundary === 'email-conflict') memory.rows.credentials.push({ did: 'other', type: 'email', value: email });
      if (boundary === 'registered') memory.rows.identities.find(row => row.id === did)!.publicKey = randomBytes(32).toString('hex');
      const before = structuredClone(memory.rows);
      const response = await registerMediaClaim(request(), input);
      expect(response?.status).toBeGreaterThanOrEqual(400);
      expect(memory.rows).toEqual(before);
    },
  );
  const accessRequest = (body: Record<string, unknown>) => new NextRequest('https://node.example/media/api/assets/asset_letter/grants', {
    method: 'PATCH', body: JSON.stringify({ source: 'recipients', ...body }),
  });
  it.each([false, true])('Access markdown saves email → pending → claimed DID → revoke with acting identity (org=%s)', async org => {
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: org ? 'personal' : owner, actingAs: org ? owner : undefined } } as never);
    document.content = '---\ntitle: Letter\n---\nBody';
    const added = await patchGrants(accessRequest({ recipient: email, delivery: 'link' }), 'asset_letter');
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({
      rows: [{ name: email, status: 'pending' }],
      recipients: { invited: [{ delivery: 'link', url: expect.stringContaining('/invite/') }] },
    });
    expect(recipientsFromContent(document.content, 'text/markdown')).toEqual([email]);
    await claimRecipient();
    const did = getInvite().toDid!;
    expect(recipientsFromContent(document.content, 'text/markdown')).toEqual([did]);
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: org ? 'personal' : owner, actingAs: org ? owner : undefined } } as never);
    const removed = await patchGrants(accessRequest({ recipient: did, revoke: true }), 'asset_letter');
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ rows: [], recipients: { revoked: [did] } });
    expect(getInvite().status).toBe('revoked');
    expect(recipientsFromContent(document.content, 'text/markdown')).toEqual([]);
    expect(canReadAsset(access(), did).allowed).toBe(false);
  });
  it.each([
    { recipient: 'invalid' }, { recipient: email, delivery: 'other' },
    { recipient: email, delivery: ['email'] }, { recipient: email, delivery: { type: 'email' } },
    { recipient: email, delivery: null },
    { recipient: email, note: 7 }, { recipient: email, note: 'a'.repeat(2001) },
  ])('Access rejects invalid input before minting: %j', async body => {
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: owner } } as never);
    const response = await patchGrants(accessRequest(body), 'asset_letter');
    expect(response.status).toBe(400);
    expect(memory.rows.invites).toHaveLength(0);
    expect(memory.rows.claimStubIndex).toHaveLength(0);
  });
  it('does not mint or change content when the Access sharing gate refuses', async () => {
    memory.rows.assets[0].mimeType = 'audio/mpeg';
    const authorize = vi.fn().mockRejectedValue(new Error('scope denied'));
    await expect(changeAccessRecipients(getAsset(), owner, email, false, '', {}, authorize)).rejects.toThrow('scope denied');
    expect(memory.rows.invites).toHaveLength(0);
    expect(document.save).not.toHaveBeenCalled();
  });
  it.each(['email', 'link'] as const)('reports %s delivery with fallback URL and no email on grant rows', async delivery => {
    const result = await applyGrants('asset_letter', owner, [{ email }], [], '', false, { delivery, note: 'For you' });
    expect(result).toMatchObject({ ok: true, recipients: {
      invited: [{ email, delivery, emailSent: delivery === 'email', url: expect.stringContaining('/invite/'), code: expect.any(String) }],
    } });
    expect(getInvite()).toMatchObject({ delivery, note: 'For you' });
    expect(sendKernelEmail).toHaveBeenCalledTimes(delivery === 'email' ? 1 : 0);
    expect(JSON.stringify(getAsset().fairManifest)).not.toContain(email);
  });
  it('reports a failed email without losing the link', async () => {
    vi.mocked(sendKernelEmail).mockResolvedValueOnce({ success: false } as never);
    expect(await share()).toMatchObject({ ok: true, recipients: { invited: [{ emailSent: false, url: expect.stringContaining('/invite/') }] } });
  });
  it('projects pending without a stub identifier, then claimed name and disclosed opened', async () => {
    memory.rows.assets[0].mimeType = 'audio/mpeg';
    await share();
    const did = getInvite().toDid!;
    expect(await listAccessRecipients(getAsset())).toEqual([{ value: email, name: email, status: 'pending' }]);
    await acceptMediaShare(new Request(request(), { headers: { 'x-media-open-disclosure': 'v1' } }), getInvite());
    await recordDisclosedOpen('asset_letter', did);
    expect(memory.rows.attestations.some(row => row.type === 'media.access.opened')).toBe(false);
    await claimRecipient({ 'x-media-open-disclosure': 'v1' });
    Object.assign(memory.rows.identities.find(row => row.id === did)!, { name: 'Recipient' });
    expect(await listAccessRecipients(getAsset())).toEqual([{ value: did, did, name: 'Recipient', status: 'claimed' }]);
    await recordDisclosedOpen('asset_letter', did);
    await recordDisclosedOpen('asset_letter', did);
    expect(memory.rows.attestations.filter(row => row.type === 'media.access.opened')).toHaveLength(1);
    expect((await listAccessRecipients(getAsset()))[0]).toMatchObject({ name: 'Recipient', status: 'opened' });
  });
  it('never records opened without disclosure, for a wrong DID, or after revoke', async () => {
    memory.rows.assets[0].mimeType = 'audio/mpeg';
    await share();
    await claimRecipient();
    const did = getInvite().toDid!;
    await recordDisclosedOpen('asset_letter', did);
    expect(memory.rows.attestations.some(row => row.type === 'media.access.opened')).toBe(false);
    await acceptMediaShare(new Request(request(), { headers: { 'x-media-open-disclosure': 'v1' } }), getInvite());
    await recordDisclosedOpen('asset_letter', 'did:imajin:wrong');
    await share([], [did]);
    await recordDisclosedOpen('asset_letter', did);
    expect(memory.rows.attestations.some(row => row.type === 'media.access.opened')).toBe(false);
    expect(getInvite().status).toBe('revoked');
  });
  it('retains mixed recipient order without disclosing pending identities', async () => {
    memory.rows.assets[0].mimeType = 'audio/mpeg';
    const friend = 'did:imajin:friend';
    memory.rows.identities.push({ id: friend, name: 'Friend' });
    await share([{ email }, friend, { email: 'second@example.org' }]);
    await claimRecipient();
    const did = getInvite().toDid!;
    expect(await listAccessRecipients(getAsset())).toEqual([
      { value: did, did, name: 'Recipient', status: 'claimed' },
      { value: friend, did: friend, name: 'Friend', status: 'granted' },
      { value: 'second@example.org', name: 'second@example.org', status: 'pending' },
    ]);
  });
  it('batches only disclosed unopened shares and remains idempotent', async () => {
    memory.rows.assets[0].mimeType = 'audio/mpeg';
    await share();
    await claimRecipient({ 'x-media-open-disclosure': 'v1' });
    const did = getInvite().toDid!;
    const disclosure = memory.rows.attestations.find(row => row.type === 'media.access.disclosed')!;
    memory.rows.invites.push(
      { ...getInvite(), id: 'second-share' },
      { ...getInvite(), id: 'already-opened' },
      { ...getInvite(), id: 'undisclosed' },
    );
    memory.rows.attestations.push(
      { ...disclosure, id: 'second-disclosure', contextId: 'second-share' },
      { ...disclosure, id: 'prior-disclosure', contextId: 'already-opened' },
      { ...disclosure, id: 'prior-open', contextId: 'already-opened', type: 'media.access.opened' },
      { ...disclosure, id: 'wrong-subject', contextId: 'undisclosed', subjectDid: owner },
    );
    await recordDisclosedOpen('asset_letter', did);
    await recordDisclosedOpen('asset_letter', did);
    const opened = memory.rows.attestations.filter(row => row.type === 'media.access.opened');
    expect(opened.map(row => row.contextId)).toEqual(['already-opened', getInvite().id, 'second-share']);
    expect(opened.every(row => row.subjectDid === did)).toBe(true);
  });
  it.each([402, 403, 404, 202, 304])('does not attempt an opened receipt on HTTP %s', async status => {
    await recordShareRead(new NextRequest('https://node.example/media/api/assets/asset_letter'), getAsset(), new Response(null, { status }));
    expect(memory.rows.attestations).toHaveLength(0);
  });
  it('rewrites the claimed email through an owner save once, retaining other frontmatter and body', async () => {
    document.content = `---\ntitle: Letter\nrecipients: [${email}]\n---\nBody`;
    await share();
    await acceptMediaShare(request(), getInvite());
    expect(document.save).not.toHaveBeenCalled();
    await claimRecipient();
    const did = getInvite().toDid!;
    expect(document.save).toHaveBeenCalledOnce();
    expect(document.save).toHaveBeenCalledWith(expect.objectContaining({
      requesterDid: owner, composedBy: owner, claimedRecipient: { email, did },
    }));
    expect(recipientsFromContent(document.content, 'text/markdown')).toEqual([did]);
    expect(document.content).toContain('title: Letter');
    expect(document.content).toContain('Body');
    await reconcileClaimedRecipients(did);
    expect(document.save).toHaveBeenCalledOnce();
    expect(getAsset().fairManifest).toMatchObject({ access: { allowedDids: [did] } });
  });
  it.each([false, true])('Access list is owner-only with effective identity (org=%s)', async org => {
    document.content = `---\nrecipients: [${email}]\n---\nBody`;
    await share();
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: org ? 'personal' : owner, actingAs: org ? owner : undefined } } as never);
    const req = new NextRequest('https://node.example/media/api/assets/asset_letter/grants');
    expect((await getRecipients(req, 'asset_letter')).status).toBe(200);
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: 'did:imajin:wrong' } } as never);
    expect((await getRecipients(req, 'asset_letter')).status).toBe(403);
  });
  it('rejects duplicate, malformed, missing removal, immutable and unauthorized Access edits', async () => {
    const authorize = vi.fn();
    memory.rows.assets[0].mimeType = 'audio/mpeg';
    await share();
    const change = (raw: unknown, revoke = false, did = owner) =>
      changeAccessRecipients(getAsset(), did, raw, revoke, '', {}, authorize);
    await expect(change(email)).rejects.toThrow('already has access');
    await expect(change('not-an-email')).rejects.toThrow('Invalid recipient');
    await expect(change('missing@example.org', true)).rejects.toThrow('Recipient not found');
    expect(await change('friend@example.org', false, 'wrong')).toMatchObject({ ok: false, status: 403 });
    memory.rows.assets[0].immutable = true;
    expect(await change('friend@example.org')).toMatchObject({ ok: false, status: 403 });
  });
  it('grants a named DID directly with no invite and a structured outcome', async () => {
    memory.rows.assets[0].mimeType = 'audio/mpeg';
    memory.rows.identities.push({ id: 'did:imajin:friend', name: 'Friend' });
    expect(await changeAccessRecipients(getAsset(), owner, 'did:imajin:friend', false, '', {}, async () => {}))
      .toMatchObject({ ok: true, recipients: { granted: ['did:imajin:friend'], invited: [] } });
    expect(memory.rows.invites).toHaveLength(0);
    expect(await listAccessRecipients(getAsset())).toEqual([{ value: 'did:imajin:friend', did: 'did:imajin:friend', name: 'Friend', status: 'granted' }]);
  });
  it.each([false, true])('uses effective sender and labels in HTTP (acting-as-org=%s)', async org => {
    vi.mocked(requireAuth).mockResolvedValue({ identity: {
      id: org ? 'did:imajin:personal' : owner, actingAs: org ? owner : undefined,
    } } as never);
    const response = await patchGrants(new NextRequest('https://node.example/media/api/assets/asset_letter/grants', {
      method: 'PATCH', body: JSON.stringify({ add: [{ email }] }),
    }), 'asset_letter');
    expect(response.status).toBe(200);
    expect(getInvite().fromDid).toBe(owner);
    expect(vi.mocked(sendKernelEmail).mock.calls[0][0].subject).toContain('Sender organization');
  });
  it('refuses delegated disclosure before resolving an email', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: 'did:imajin:agent', actingFor: owner } } as never);
    const response = await patchGrants(new NextRequest('https://node.example/media/api/assets/asset_letter/grants', {
      method: 'PATCH', body: JSON.stringify({ add: [{ email }] }),
    }), 'asset_letter');
    expect(response.status).toBe(403);
    expect(memory.rows.claimStubIndex).toHaveLength(0);
  });
  it('keeps a priced mp3 and .fair split intact: claim, settle, redeem a buyer-bound receipt', async () => {
    const manifest: FairManifestV11 = {
      fair: '1.1', version: '1.1', id: 'asset_letter', type: 'audio/mpeg', owner, created: new Date().toISOString(),
      access: { type: 'private' },
      attribution: [{ did: owner, role: 'creator', share: 0.8 }, { did: 'did:imajin:producer', role: 'producer', share: 0.2 }],
      distribution: { reproduction: { allowed: true, price: { amount: 250, currency: 'USD' } } },
    };
    Object.assign(memory.rows.assets[0], { mimeType: 'audio/mpeg', filename: 'song.mp3', fairManifest: manifest });
    await share();
    await claimRecipient();
    const buyer = getInvite().toDid!;
    expect(getAsset().fairManifest).toMatchObject({ attribution: manifest.attribution, distribution: manifest.distribution });
    const url = 'https://node.example/media/api/assets/asset_letter';
    expect((await handleSettlement(new NextRequest(url), 'asset_letter', getAsset().fairManifest as FairManifestV11, 'reproduction'))?.status).toBe(402);
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: buyer } } as never);
    const response = await initiateSettlement(new NextRequest(`${url}/settle`, {
      method: 'POST', body: JSON.stringify({ scheme: 'mjnx-direct' }),
    }), { params: Promise.resolve({ id: 'asset_letter' }) });
    expect(response.status).toBe(200);
    const settlement = memory.rows.settlements[0];
    expect(settlement).toMatchObject({ buyerDid: buyer, amount: 250, currency: 'USD', status: 'pending' });
    expect(settlement.fairManifestDigest).toMatch(/^sha256:/);
    const receipt = await signReceipt({
      iss: 'node', aud: 'asset:asset_letter', sub: settlement.id, buyer,
      action: 'reproduction', amount: 250, currency: 'USD', manifestDigest: settlement.fairManifestDigest,
    }, await loadSigningKey(process.env.AUTH_PRIVATE_KEY!));
    Object.assign(settlement, { status: 'settled', receiptToken: receipt });
    const paidRequest = new NextRequest(url, { headers: { 'X-Payment-Receipt': receipt } });
    expect(await handleSettlement(paidRequest, 'asset_letter', getAsset().fairManifest as FairManifestV11, 'reproduction')).toBeNull();
    expect(memory.rows.accessLog[0]).toMatchObject({ buyerDid: buyer, settlementId: settlement.id });
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: 'did:imajin:wrong' } } as never);
    expect((await handleSettlement(paidRequest, 'asset_letter', manifest, 'reproduction'))?.status).toBe(403);
    await share([], [{ email }]);
    expect(canReadAsset(access(), buyer).allowed).toBe(false);
  });
  it('mints one stub, one grant and one invite with metadata-only reason; retries are idempotent', async () => {
    expect((await share([{ email: ' Recipient@Example.org ' }, { email }])).ok).toBe(true);
    expect((await share()).ok).toBe(true);
    expect(memory.rows.claimStubIndex).toHaveLength(1);
    expect(memory.rows.invites).toHaveLength(1);
    const invite = getInvite();
    expect(getAsset().fairManifest).toMatchObject({ access: { allowedDids: [invite.toDid] } });
    expect(invite).toMatchObject({ fromDid: owner, reasonContextId: 'asset_letter', reasonContextType: 'media_asset' });
    expect(invite.note).toBe('Shared “A personal letter” (text/markdown) with you.');
    expect(sendKernelEmail).toHaveBeenCalledOnce();
    expect(vi.mocked(sendKernelEmail).mock.calls[0][0]).toMatchObject({ ownerDid: owner, to: email });
    expect(JSON.stringify(memory.rows.attestations)).not.toContain(email);
  });
  it('silently reuses a stub introduced by another vertical and supports a mixed DID/email add', async () => {
    const prior = await mintOrAccrueClaimableStub(email);
    const result = await share(['did:imajin:friend', { email }]);
    expect(result.ok).toBe(true);
    expect(memory.rows.claimStubIndex).toHaveLength(1);
    expect(getInvite().toDid).toBe(prior.did);
    expect(getAsset().fairManifest).toMatchObject({ access: { allowedDids: ['did:imajin:friend', prior.did] } });
  });
  it('resolves a registered email without shadowing it with a stub', async () => {
    memory.rows.credentials.push({ did: 'did:imajin:registered', type: 'email', value: email });
    expect((await share()).ok).toBe(true);
    expect(memory.rows.claimStubIndex).toHaveLength(0);
    expect(getInvite().toDid).toBe('did:imajin:registered');
    expect((await authorizeAssetRead(access(), getInvite().toDid)).allowed).toBe(true);
    expect((await acceptMediaShare(request(), getInvite())).status).toBe(401);
  });
  it('refuses expired or missing-identity stubs even if email verification was recorded', async () => {
    await share();
    const did = getInvite().toDid!;
    memory.rows.claimStubIndex[0].claimantVerifiedAt = new Date();
    expect(await isClaimPending(did)).toBe(true);
    memory.rows.identities = memory.rows.identities.filter(row => row.id !== did);
    expect(await isClaimPending(did)).toBe(true);
    memory.rows.claimStubIndex[0].stubStatus = 'expired';
    expect((await authorizeAssetRead(access(), did)).allowed).toBe(false);
  });
  it.each(['email', 'did'])('revokes by %s before claim, voiding the invite and denying content', async by => {
    await share();
    const invite = getInvite();
    const stale = { ...invite };
    expect((await share([], by === 'email' ? [{ email }] : [invite.toDid!])).ok).toBe(true);
    expect(getInvite().status).toBe('revoked');
    expect(await mediaShareAvailable(stale)).toBe(false);
    expect((await acceptMediaShare(request(), stale)).status).toBe(410);
    expect(canReadAsset(access(), stale.toDid).allowed).toBe(false);
  });
  it('requires signup after email verification, preserves the stub DID and prior grants, then rechecks revocation', async () => {
    await share();
    const invite = getInvite();
    const did = invite.toDid!;
    const identitiesBefore = memory.rows.identities.length;
    expect((await acceptMediaShare(request(), invite)).status).toBe(401);
    expect(getInvite().status).toBe('pending');
    await verifyClaimantEmail(email);
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: did } } as never);
    expect((await acceptMediaShare(request(), invite)).status).toBe(401);
    expect((await authorizeAssetRead(access(), did)).allowed).toBe(false);
    await claimRecipient();
    expect(memory.rows.identities).toHaveLength(identitiesBefore);
    expect(memory.rows.claimStubIndex).toHaveLength(1);
    expect(memory.rows.profiles[0]).toMatchObject({ did, displayName: 'Recipient' });
    expect(memory.rows.credentials.every(row => row.did === did)).toBe(true);
    expect(getAsset().fairManifest).toMatchObject({ access: { allowedDids: [did] } });
    expect((await (await acceptMediaShare(request(), getInvite())).json()).redirectUrl)
      .toBe('https://node.example/media/api/assets/asset_letter');
    expect((await authorizeAssetRead(access(), did)).allowed).toBe(true);
    await share([], [{ email }]);
    expect((await authorizeAssetRead(access(), did)).allowed).toBe(false);
    expect((await acceptMediaShare(request(), getInvite())).status).toBe(410);
    expect(memory.rows.attestations.map(row => row.type)).toContain('key.rotated');
  });
  it('denies legacy email-only sessions even after their old acceptance upgraded the tier', async () => {
    await share();
    memory.rows.invites[0].status = 'accepted';
    await verifyClaimantEmail(email);
    const did = getInvite().toDid!;
    expect(memory.rows.identities.find(row => row.id === did)?.tier).toBe('preliminary');
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: did } } as never);
    expect((await acceptMediaShare(request(), getInvite())).status).toBe(401);
    const denied = await readAsset(new NextRequest('https://node.example/media/api/assets/asset_letter'), {
      params: Promise.resolve({ id: 'asset_letter' }),
    });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ error: 'Authentication required' });
    await claimRecipient();
    expect((await authorizeAssetRead(access(), did)).allowed).toBe(true);
  });
  it('rejects the wrong authenticated DID without rebinding the invite', async () => {
    await share();
    const originalDid = getInvite().toDid;
    vi.mocked(requireAuth).mockResolvedValue({ identity: { id: 'did:imajin:wrong' } } as never);
    expect((await acceptMediaShare(request(), getInvite())).status).toBe(403);
    expect(getInvite().toDid).toBe(originalDid);
    expect(getInvite().status).toBe('pending');
  });
  it.each([
    { state: 'missing', expected: 404 }, { state: 'deleted', expected: 404 },
    { state: 'immutable', expected: 403 }, { state: 'wrong-owner', expected: 403 },
  ])('has no identity, email or invite side effects for $state', async ({ state, expected }) => {
    if (state === 'missing') memory.rows.assets = [];
    if (state === 'deleted') memory.rows.assets[0].status = 'deleted';
    if (state === 'immutable') memory.rows.assets[0].immutable = true;
    const result = await share(undefined, [], state === 'wrong-owner' ? 'did:imajin:wrong' : owner);
    expect(result).toMatchObject({ ok: false, status: expected });
    expect(memory.rows.claimStubIndex).toHaveLength(0);
    expect(memory.rows.invites).toHaveLength(0);
    expect(sendKernelEmail).not.toHaveBeenCalled();
  });
  it('returns 400 for malformed email without changing the asset', async () => {
    expect(await share([{ email: 'invalid' }])).toMatchObject({ ok: false, status: 400 });
    expect(memory.rows.claimStubIndex).toHaveLength(0);
  });
  it('rolls back grant and invite changes when signing is unavailable', async () => {
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    expect(await share()).toMatchObject({ ok: false, status: 503 });
    expect(getAsset().fairManifest).toMatchObject({ access: { type: 'private' } });
    expect(memory.rows.invites).toHaveLength(0);
    expect(sendKernelEmail).not.toHaveBeenCalled();
  });
  it('revoking an unknown email never mints an identity', async () => {
    expect((await share([], [{ email }])).ok).toBe(true);
    expect(memory.rows.claimStubIndex).toHaveLength(0);
  });
  it('a re-share creates a new invite but never resurrects the revoked link', async () => {
    await share();
    const stale = { ...getInvite() };
    await share([], [{ email }]);
    await share();
    expect(memory.rows.invites).toHaveLength(2);
    expect(await mediaShareAvailable({ ...stale, status: 'revoked' })).toBe(false);
    expect(await mediaShareAvailable(memory.rows.invites[1] as typeof invites.$inferSelect)).toBe(true);
  });
  it('retains grants and invite history if mail transport fails', async () => {
    vi.mocked(sendKernelEmail).mockRejectedValueOnce(new Error('mail unavailable'));
    expect((await share()).ok).toBe(true);
    expect(memory.rows.invites).toHaveLength(1);
  });
  it('verifies sender-attributed node-witness signatures and detects a changed recipient', async () => {
    await share();
    const proof = memory.rows.attestations.find(row => row.type === 'media.access.granted')!;
    const payload = {
      subject_did: proof.subjectDid, type: proof.type, context_id: proof.contextId,
      context_type: proof.contextType, payload: proof.payload, issued_at: proof.issuedAt.getTime(),
    };
    const key = authCrypto.getPublicKey(process.env.AUTH_PRIVATE_KEY!);
    expect(proof.issuerDid).toBe(owner);
    expect(proof.payload.senderDid).toBe(owner);
    expect(await authCrypto.verify(proof.signature, canonicalize(payload), key)).toBe(true);
    expect(await authCrypto.verify(proof.signature, canonicalize({ ...payload, subject_did: 'did:imajin:wrong' }), key)).toBe(false);
    expect((await prepareMechanicalAttestation({
      subjectDid: owner, type: 'media.access.granted', contextId: 'test', contextType: 'media_asset', payload: {},
    })).signature).toBeTruthy();
  });
});
