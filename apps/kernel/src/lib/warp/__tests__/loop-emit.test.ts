/**
 * Tests for `emitWarpRunLoopEvent` (#2296) — the kernel-node-witnessed
 * signing + ingest bridge that puts a Warp run transition onto the loop
 * registry rail. `getNodeSigningIdentity`, `ingestLoopEvent`, and the
 * `@imajin/auth` crypto primitives are all mocked, so these pin the exact
 * envelope/signature shape without touching a real database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getNodeSigningIdentityMock, ingestLoopEventMock, signSyncMock, canonicalizeMock, logMock, observeArtifactMock } = vi.hoisted(
  () => ({
    getNodeSigningIdentityMock: vi.fn(),
    ingestLoopEventMock: vi.fn(),
    observeArtifactMock: vi.fn(),
    signSyncMock: vi.fn(),
    canonicalizeMock: vi.fn((value: unknown) => JSON.stringify(value)),
    logMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  }),
);

vi.mock('@imajin/logger', () => ({
  createLogger: () => logMock,
}));

vi.mock('@imajin/auth', () => ({
  canonicalize: canonicalizeMock,
  crypto: { signSync: signSyncMock },
}));

vi.mock('@/src/lib/vault/sealing', () => ({
  getNodeSigningIdentity: getNodeSigningIdentityMock,
}));

vi.mock('@/src/lib/loops/ingest', () => ({
  ingestLoopEvent: ingestLoopEventMock,
}));
vi.mock('@/src/lib/github/loop-observe', () => ({ observeWarpPullRequestArtifact: observeArtifactMock }));

import { emitWarpRunLoopEvent, type WarpRunLoopTransition } from '../loop-emit';

const NODE_IDENTITY = {
  privateKeyHex: 'a'.repeat(64),
  senderPubkey: 'B'.repeat(64), // uppercase on purpose — the module must lowercase it
  senderDid: 'did:imajin:node-witness',
};

const TRANSITION: WarpRunLoopTransition = {
  type: 'loop.started',
  runId: 'run-123',
  principalDid: 'did:imajin:veteze',
  actorDid: 'did:imajin:jin',
  parentRunId: 'run-parent-1',
  state: 'queued',
  summary: 'Warp run dispatched (veteze-jin)',
  at: '2026-09-23T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  getNodeSigningIdentityMock.mockReturnValue(NODE_IDENTITY);
  signSyncMock.mockReturnValue('CAFE'.repeat(32)); // 128 hex chars, uppercase on purpose
  ingestLoopEventMock.mockResolvedValue({ ok: true });
});

describe('emitWarpRunLoopEvent', () => {
  it('retains the worker host inside the signed start payload', async () => {
    await emitWarpRunLoopEvent({ ...TRANSITION, host: 'imajin-ml' });
    const request = ingestLoopEventMock.mock.calls[0][0];
    expect(request.payload.host).toBe('imajin-ml');
    expect(canonicalizeMock).toHaveBeenCalledWith({ type: 'loop.started', payload: request.payload });
  });
  it.each(['loop.started', 'loop.progress', 'loop.blocked', 'loop.finished'] as const)(
    'signs actor/org attribution on %s without changing principal', async type => {
      await emitWarpRunLoopEvent({ ...TRANSITION, type, orgDid: 'did:imajin:org' });
      const request = ingestLoopEventMock.mock.calls[0][0];
      expect(request.payload).toMatchObject({
        principal: TRANSITION.principalDid, actorDid: TRANSITION.actorDid, orgDid: 'did:imajin:org',
      });
      expect(canonicalizeMock).toHaveBeenCalledWith({ type, payload: request.payload });
    },
  );
  it('omits orgDid for a personal key', async () => {
    await emitWarpRunLoopEvent(TRANSITION);
    expect(ingestLoopEventMock.mock.calls[0][0].payload).not.toHaveProperty('orgDid');
  });
  it('includes the text-free brief descriptor in the exact payload covered by the signature', async () => {
    const brief = { hash: 'a'.repeat(64), assetId: 'asset_brief', storage: 'full-text' as const, browserTesting: 'no' as const };
    await emitWarpRunLoopEvent({ ...TRANSITION, brief });
    const request = ingestLoopEventMock.mock.calls[0][0];
    expect(request.payload.brief).toEqual(brief);
    expect(canonicalizeMock).toHaveBeenCalledWith({ type: 'loop.started', payload: request.payload });
  });
  it('confirms accepted reconciliation through node-witnessed ingest, not a row write', async () => {
    const accepted = await emitWarpRunLoopEvent({
      ...TRANSITION, type: 'loop.finished', state: 'resolved', summary: 'resolved · PR #2993 merged',
    });
    expect(accepted).toBe(true);
    expect(ingestLoopEventMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'loop.finished', publisherDid: NODE_IDENTITY.senderDid,
      payload: expect.objectContaining({ state: 'resolved', summary: 'resolved · PR #2993 merged' }),
      signature: expect.objectContaining({ alg: 'ed25519' }),
    }));
  });
  it('observes every confirmed PR artifact in the same transition without treating a run finish as PR closure', async () => {
    const prs = ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'];
    await emitWarpRunLoopEvent({ ...TRANSITION, type: 'loop.finished', prArtifacts: prs });
    expect(observeArtifactMock.mock.calls).toEqual(prs.map((url) => [TRANSITION.principalDid, url, TRANSITION.runId, TRANSITION.at]));
  });
  it('does not turn refs.pr alone into an artifact appearance event', async () => {
    await emitWarpRunLoopEvent({ ...TRANSITION, refs: { pr: 'https://github.com/o/r/pull/1' } });
    expect(observeArtifactMock).not.toHaveBeenCalled();
  });
  it('does not observe artifacts when the Warp lifecycle itself failed ingest', async () => {
    ingestLoopEventMock.mockResolvedValueOnce({ ok: false, error: 'denied' });
    await emitWarpRunLoopEvent({ ...TRANSITION, prArtifacts: ['https://github.com/o/r/pull/1'] });
    expect(observeArtifactMock).not.toHaveBeenCalled();
  });
  it('includes available refs but never permits overriding the authoritative runId', async () => {
    await emitWarpRunLoopEvent({ ...TRANSITION, refs: { runId: 'wrong', issue: 'https://github.com/o/r/issues/1', pr: 'https://github.com/o/r/pull/2' } });
    expect(ingestLoopEventMock.mock.calls[0][0].payload.refs).toEqual({
      runId: TRANSITION.runId, issue: 'https://github.com/o/r/issues/1', pr: 'https://github.com/o/r/pull/2',
    });
  });
  it('ingests with publisherDid = the kernel node witness, never the dispatching DID', async () => {
    await emitWarpRunLoopEvent(TRANSITION);

    expect(ingestLoopEventMock).toHaveBeenCalledTimes(1);
    const [request] = ingestLoopEventMock.mock.calls[0] as [Record<string, unknown>];
    expect(request.publisherDid).toBe(NODE_IDENTITY.senderDid);
    expect(request.publisherDid).not.toBe(TRANSITION.principalDid);
  });

  it('builds the common loop envelope: loopId = runId, kind = warp.run, principal = onBehalfOf DID', async () => {
    await emitWarpRunLoopEvent(TRANSITION);

    const [request] = ingestLoopEventMock.mock.calls[0] as [{ type: string; payload: Record<string, unknown> }];
    expect(request.type).toBe('loop.started');
    expect(request.payload).toMatchObject({
      loopId: 'run-123',
      kind: 'warp.run',
      principal: 'did:imajin:veteze',
      parentLoopId: 'run-parent-1',
      refs: { runId: 'run-123' },
      state: 'queued',
      summary: 'Warp run dispatched (veteze-jin)',
      at: '2026-09-23T00:00:00.000Z',
    });
  });

  it('passes null parentLoopId through untouched when the transition carries no parent', async () => {
    await emitWarpRunLoopEvent({ ...TRANSITION, parentRunId: null });

    const [request] = ingestLoopEventMock.mock.calls[0] as [{ payload: Record<string, unknown> }];
    expect(request.payload.parentLoopId).toBeNull();
  });

  it('signs { type, payload } and lower-cases the hex keyId/sig, mirroring operator.approval.decided\u2019s witness posture', async () => {
    await emitWarpRunLoopEvent(TRANSITION);

    const [request] = ingestLoopEventMock.mock.calls[0] as [
      { type: string; payload: Record<string, unknown>; signature: Record<string, unknown> },
    ];
    expect(canonicalizeMock).toHaveBeenCalledWith({ type: request.type, payload: request.payload });
    expect(signSyncMock).toHaveBeenCalledWith(canonicalizeMock.mock.results[0]?.value, NODE_IDENTITY.privateKeyHex);
    expect(request.signature).toEqual({
      keyId: NODE_IDENTITY.senderPubkey.toLowerCase(),
      alg: 'ed25519',
      sig: 'cafe'.repeat(32),
    });
  });

  it('logs a warning (never throws) when ingestLoopEvent rejects the event', async () => {
    ingestLoopEventMock.mockResolvedValue({ ok: false, error: 'Invalid publisher signature', status: 400 });

    await expect(emitWarpRunLoopEvent(TRANSITION)).resolves.toBeUndefined();
    expect(logMock.warn).toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('never throws when getNodeSigningIdentity itself throws (e.g. AUTH_PRIVATE_KEY missing)', async () => {
    getNodeSigningIdentityMock.mockImplementation(() => {
      throw new Error('AUTH_PRIVATE_KEY is required in production');
    });

    await expect(emitWarpRunLoopEvent(TRANSITION)).resolves.toBeUndefined();
    expect(ingestLoopEventMock).not.toHaveBeenCalled();
    expect(logMock.error).toHaveBeenCalled();
  });

  it('never throws when ingestLoopEvent itself rejects', async () => {
    ingestLoopEventMock.mockRejectedValue(new Error('bus unavailable'));

    await expect(emitWarpRunLoopEvent(TRANSITION)).resolves.toBeUndefined();
    expect(logMock.error).toHaveBeenCalled();
  });
});
