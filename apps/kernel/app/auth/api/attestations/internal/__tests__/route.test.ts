/**
 * Tests for POST /auth/api/attestations/internal — the `attestation.created`
 * bus emit added in #1820.
 *
 * This route previously never published `attestation.created` at all, and
 * always hardcoded `pendingSignature: false`. It now reads `pending` and
 * `originUrl` from the request body (threaded by `emitAttestation()` for
 * callers like the supply receipt flow), defaulting `pendingSignature` to
 * false so the many one-shot system attestations (identity, vouch, ticket
 * receipts, etc.) that flow through this route via `emitAttestation()` never
 * trigger the `attestation-notify` reactor.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { useVaultInternalKey } from '../../../__tests__/internal-api-key-auth-test-support';

const ISSUER = 'did:imajin:alice';
const SUBJECT = 'did:imajin:bob';
const API_KEY = 'internal-api-key';
const DELEGATOR = 'did:imajin:ryan';

const h = vi.hoisted(() => ({
  mockReturning: vi.fn(),
  mockPublish: vi.fn().mockResolvedValue(undefined),
  mockInsertValues: vi.fn(),
  mockIntrospectGrant: vi.fn(),
  mockSignSync: vi.fn().mockReturnValue('fake-signature'),
  error: vi.fn(),
}));

vi.mock('@/src/lib/vault/internal-secret', async () =>
  (await import('@/app/auth/api/__tests__/internal-api-key-auth-test-support')).internalSecretModuleMock);

vi.mock('@/src/db', () => ({
  db: {
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        h.mockInsertValues(values);
        return { returning: h.mockReturning };
      },
    }),
  },
  attestations: {},
}));

vi.mock('@/src/lib/auth/grants', () => ({
  introspectGrant: h.mockIntrospectGrant,
}));

vi.mock('@imajin/auth', async () => ({
  canonicalize: (obj: unknown) => JSON.stringify(obj),
  crypto: { signSync: h.mockSignSync },
  ATTESTATION_TYPES: (await import('../../../../../../../../packages/auth/src/types/attestation')).ATTESTATION_TYPES,
  KEY_ROTATED_ATTESTATION_TYPE: 'key.rotated',
  verifyNostrSig: vi.fn(),
  DISCLOSURE_SCOPES: ['parties', 'connections', 'network', 'public'],
  DEFAULT_DISCLOSURE_SCOPE: 'parties',
  isDisclosureScope: (v: string) => ['parties', 'connections', 'network', 'public'].includes(v),
  capabilityForDelegatedAttestationType: (type: string) => (type === 'intro_proposed' ? 'intros:propose' : null),
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ error: h.error, info: vi.fn(), warn: vi.fn() }),
}));

vi.mock('@imajin/bus', () => ({ publish: h.mockPublish }));

vi.mock('@/src/lib/auth/attestation-type-registry', () => ({
  isRegisteredAttestationType: vi.fn().mockResolvedValue(false),
}));

import { POST } from '../route';

function makeReq(body: unknown, opts: { origin?: string; apiKey?: string } = {}): NextRequest {
  const headers = new Headers();
  headers.set('authorization', `Bearer ${opts.apiKey ?? API_KEY}`);
  if (opts.origin) headers.set('origin', opts.origin);
  return { headers, json: async () => body } as unknown as NextRequest;
}

function publishedPayload(): Record<string, unknown> {
  return h.mockPublish.mock.calls[0][1].payload as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  useVaultInternalKey(API_KEY);
  vi.stubEnv('AUTH_PRIVATE_KEY', 'fake-private-key');
  h.mockSignSync.mockReturnValue('fake-signature');
  h.mockReturning.mockResolvedValue([{ id: 'att_internal_123' }]);
  h.mockPublish.mockResolvedValue(undefined);
  h.mockIntrospectGrant.mockResolvedValue({ authorized: false, reason: 'No active, unexpired grant covers this capability and audience' });
});
afterEach(() => vi.unstubAllEnvs());

describe('safe failure logging', () => {
  const sensitive = 'buyer@example.test Bearer fixture https://private.test/?token=fixture';
  const body = { issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created' };

  it('identifies missing signing configuration without recording key material', async () => {
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    expect((await POST(makeReq(body))).status).toBe(500);
    expect(h.error.mock.calls).toEqual([
      [{ status: 500, code: 'ATTESTATION_SIGNING_UNCONFIGURED' }, 'AUTH_PRIVATE_KEY not set — cannot sign attestation'],
    ]);
  });

  it('does not log a sensitive signing exception', async () => {
    h.mockSignSync.mockImplementationOnce(() => { throw new Error(sensitive); });
    const response = await POST(makeReq(body));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Signing failed' });
    expect(h.error.mock.calls).toEqual([
      [{ status: 500, code: 'ATTESTATION_SIGNING_FAILED' }, 'Failed to sign attestation'],
    ]);
  });

  it('does not log a sensitive database exception', async () => {
    h.mockReturning.mockRejectedValueOnce(new Error(sensitive));
    const response = await POST(makeReq(body));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to store attestation' });
    expect(h.error.mock.calls).toEqual([
      [{ status: 500, code: 'ATTESTATION_INSERT_FAILED' }, 'Failed to insert attestation'],
    ]);
  });

  it('identifies a failed background publish without logging its sensitive rejection', async () => {
    h.mockPublish.mockRejectedValueOnce(new Error(sensitive));
    expect((await POST(makeReq(body))).status).toBe(201);
    expect(h.error.mock.calls).toEqual([
      [{ code: 'ATTESTATION_PUBLISH_FAILED' }, 'attestation.created publish failed'],
    ]);
  });
});

describe('node-issued-only types (#2081)', () => {
  it.each(['domain.verified', 'domain.revoked'])('rejects internal %s even with the service key', async (type) => {
    const res = await POST(makeReq({ issuer_did: ISSUER, subject_did: SUBJECT, type }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: `Attestation type "${type}" requires the verified domain ceremony` });
    expect(h.mockInsertValues).not.toHaveBeenCalled();
    expect(h.mockPublish).not.toHaveBeenCalled();
  });
  it.each(['onboard.link.sent', 'onboard.link.requested', 'inference.channel-speaker'])('rejects caller-forged %s even with an internal credential', async (type) => {
    const res = await POST(makeReq({
      issuer_did: 'did:imajin:node', subject_did: SUBJECT, type,
    }));
    expect(res.status).toBe(403);
    expect(h.mockSignSync).not.toHaveBeenCalled();
    expect(h.mockInsertValues).not.toHaveBeenCalled();
  });
  it('rejects key.rotated even with a valid internal API key, before signing or inserting', async () => {
    const res = await POST(
      makeReq({ issuer_did: 'did:imajin:node', subject_did: 'did:imajin:node', type: 'key.rotated', payload: { junk: true } }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Attestation type "key.rotated" is node-issued only' });
    expect(h.mockInsertValues).not.toHaveBeenCalled();
    expect(h.mockPublish).not.toHaveBeenCalled();
  });

  it('still rejects an unknown type with 400', async () => {
    const res = await POST(makeReq({ issuer_did: ISSUER, subject_did: SUBJECT, type: 'not.a.type' }));

    expect(res.status).toBe(400);
  });
});

describe('attestation.created payload (internal route)', () => {
  it.each(['vault.deployment-read.fetched', 'vault.deployment-read.acked'])('signs and persists registered gateway provenance %s', async type => {
    const payload = {
      repository: 'ima-jin/imajin-ai', recipientDid: 'did:imajin:gateway',
      purpose: 'infer-passthrough/github-deploy-read', grantId: 'vdg_fixture',
    };
    const response = await POST(makeReq({
      issuer_did: 'did:imajin:node', subject_did: SUBJECT, type,
      context_id: 'vdg_fixture', context_type: 'vault.delegation', payload,
    }));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ id: 'att_internal_123' });
    expect(h.mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ type, payload, signature: 'fake-signature' }));
    expect(publishedPayload()).toMatchObject({ type, pendingSignature: false });
  });
  it.each([
    'search-console.sites.list', 'search-console.searchAnalytics.query', 'search-console.urlInspection.inspect',
    'business-profile.locations.list', 'business-profile.reviews.list',
  ])('accepts canonical Google read metadata for %s and signs/stores owner-slot provenance (#2894)', async (operation) => {
    const ownerDid = 'did:imajin:organization';
    const payload = {
      ownerDid,
      onBehalfOf: ownerDid,
      slot: 'marketing',
      operation,
      context_id: ownerDid,
      context_type: 'google',
    };
    const res = await POST(makeReq({
      issuer_did: ownerDid, subject_did: ownerDid, type: 'google.data.read',
      context_id: ownerDid, context_type: 'google', payload,
    }));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: 'att_internal_123' });
    expect(h.mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({
      issuerDid: ownerDid, subjectDid: ownerDid, type: 'google.data.read',
      contextId: ownerDid, contextType: 'google', payload, signature: 'fake-signature',
    }));
    expect(publishedPayload()).toMatchObject({
      type: 'google.data.read', issuerDid: ownerDid, subjectDid: ownerDid, pendingSignature: false,
    });
    expect(h.mockIntrospectGrant).not.toHaveBeenCalled();
    expect(JSON.parse(h.mockSignSync.mock.calls[0][0])).toMatchObject({
      subject_did: ownerDid, type: 'google.data.read', payload,
    });
  });
  it('publishes attestation.created after inserting the row', async () => {
    const res = await POST(
      makeReq({ issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created' }),
    );

    expect(res.status).toBe(201);
    expect(h.mockPublish).toHaveBeenCalledTimes(1);
    expect(h.mockPublish.mock.calls[0][0]).toBe('attestation.created');
    expect(publishedPayload()).toMatchObject({
      attestationId: 'att_internal_123',
      type: 'identity.created',
      issuerDid: ISSUER,
      subjectDid: SUBJECT,
    });
  });

  it('derives originUrl from the Origin header when the caller is a browser-facing app', async () => {
    await POST(
      makeReq(
        { issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created' },
        { origin: 'https://xprize.example.com' },
      ),
    );

    expect(publishedPayload().originUrl).toBe('https://xprize.example.com');
  });

  it('omits originUrl for a plain service-to-service call with no Origin header', async () => {
    await POST(makeReq({ issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created' }));

    expect(publishedPayload().originUrl).toBeUndefined();
  });

  it('sets pendingSignature true when the caller passes pending: true (#1820)', async () => {
    await POST(
      makeReq({ issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created', pending: true }),
    );

    expect(publishedPayload().pendingSignature).toBe(true);
  });

  it('defaults pendingSignature to false when the caller omits pending (#1820)', async () => {
    await POST(makeReq({ issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created' }));

    expect(publishedPayload().pendingSignature).toBe(false);
  });

  it('ignores a non-boolean pending value (defaults to false)', async () => {
    await POST(
      makeReq({ issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created', pending: 'true' }),
    );

    expect(publishedPayload().pendingSignature).toBe(false);
  });

  it('prefers an explicit body.originUrl over Origin-header derivation (#1820)', async () => {
    await POST(
      makeReq(
        { issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created', originUrl: 'https://supplier.example.com' },
        { origin: 'https://should-not-be-used.example.com' },
      ),
    );

    expect(publishedPayload().originUrl).toBe('https://supplier.example.com');
  });

  it('falls back to the Origin header when body.originUrl is absent (#1820)', async () => {
    await POST(
      makeReq(
        { issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created' },
        { origin: 'https://xprize.example.com' },
      ),
    );

    expect(publishedPayload().originUrl).toBe('https://xprize.example.com');
  });

  it('does not publish when the request is unauthorized', async () => {
    const res = await POST(
      makeReq(
        { issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created' },
        { apiKey: 'wrong-key' },
      ),
    );

    expect(res.status).toBe(401);
    expect(h.mockPublish).not.toHaveBeenCalled();
  });

  // Regression guard for #2037: emit-attestation.ts used to send
  // AUTH_INTERNAL_API_KEY, which this route never checked, so every
  // mechanical attestation forward was silently rejected. This route must
  // keep checking ATTESTATION_INTERNAL_API_KEY exclusively.
  it('rejects a caller presenting AUTH_INTERNAL_API_KEY\'s value instead of ATTESTATION_INTERNAL_API_KEY\'s (#2037)', async () => {
    process.env.AUTH_INTERNAL_API_KEY = 'a-different-legacy-key';

    const res = await POST(
      makeReq(
        { issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created' },
        { apiKey: process.env.AUTH_INTERNAL_API_KEY },
      ),
    );

    expect(res.status).toBe(401);
    expect(h.mockPublish).not.toHaveBeenCalled();

    delete process.env.AUTH_INTERNAL_API_KEY;
  });
});

// #1895 / #1897 — RFC #1881 revocation finding: this internal route shares
// resolveEnvelopeFields with the public route, and must mirror the same
// live-grant verification for payload.delegator_did.
describe('delegated attestations (#1895, #1897)', () => {
  function delegatedBody(overrides: Record<string, unknown> = {}) {
    return {
      issuer_did: ISSUER,
      subject_did: SUBJECT,
      type: 'intro_proposed',
      payload: { delegator_did: DELEGATOR },
      ...overrides,
    };
  }

  it('rejects with 403 when no grant exists at all from the claimed delegator (absent grant)', async () => {
    h.mockIntrospectGrant.mockResolvedValue({ authorized: false, reason: 'No active, unexpired grant covers this capability and audience' });

    const res = await POST(makeReq(delegatedBody()));

    expect(res.status).toBe(403);
    expect(h.mockPublish).not.toHaveBeenCalled();
    expect(h.mockIntrospectGrant).toHaveBeenCalledWith({
      agentDid: ISSUER,
      capability: 'intros:propose',
      targetDid: SUBJECT,
      delegatorDid: DELEGATOR,
    });
  });

  it('rejects with 403 when the delegator revoked the grant before this write (revoked grant)', async () => {
    h.mockIntrospectGrant.mockResolvedValue({ authorized: false, reason: 'No active, unexpired grant covers this capability and audience' });

    const res = await POST(makeReq(delegatedBody()));

    expect(res.status).toBe(403);
    expect(h.mockInsertValues).not.toHaveBeenCalled();
  });

  it('accepts and records the verified grantId when a live grant covers the claimed delegator', async () => {
    h.mockIntrospectGrant.mockResolvedValue({ authorized: true, grantId: 'grant_live_456', delegatorDid: DELEGATOR, agentDid: ISSUER });

    const res = await POST(makeReq(delegatedBody()));

    expect(res.status).toBe(201);
    expect(h.mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ delegatorDid: DELEGATOR, delegationGrantId: 'grant_live_456' }),
    );
  });

  it('never calls introspectGrant for a self-issued attestation (no delegator_did)', async () => {
    await POST(makeReq({ issuer_did: ISSUER, subject_did: SUBJECT, type: 'identity.created' }));

    expect(h.mockIntrospectGrant).not.toHaveBeenCalled();
  });
});
