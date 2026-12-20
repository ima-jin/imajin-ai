import { createHash, randomBytes } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sign: vi.fn(), insert: vi.fn() }));
vi.mock('@/src/db', () => ({ db: { insert: () => ({ values: h.insert }) }, attestations: {} }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: h.sign }));
import { auditedRemoteMcpCall, type RemoteCallEvidence } from '../remote-mcp-audit';

const call = {
  agentDid: 'did:imajin:agent', actingForDid: 'did:imajin:owner', grantId: 'grant_write',
  readGrantId: 'grant_read', connectionId: 'a'.repeat(48), connectionName: 'Imajin kernel',
  server: 'https://mcp.example.test/mcp', tool: 'read_record',
  arguments: { nested: { fields: ['name', 'résumé'], count: 2 }, token: 'a non-credential request field' },
};
const bytes = Buffer.from(' { "jsonrpc": "2.0", "id": 2, "result": {"content":[{"text":"résumé"}]} }\n');
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const result = { content: [{ text: 'résumé' }] };
function serve(evidence: RemoteCallEvidence) {
  evidence.response(200);
  evidence.chunk(bytes);
  evidence.complete();
  return Promise.resolve(result);
}
beforeEach(() => {
  vi.resetAllMocks();
  h.sign.mockImplementation(async value => ({ ...value, signature: 'signed' }));
  h.insert.mockResolvedValue(undefined);
});
it('awaits two signed durable halves with request arguments, attribution, times and only response digest/size', async () => {
  const upstream = vi.fn(async evidence => {
    expect(h.insert).toHaveBeenCalledTimes(1);
    return serve(evidence);
  });
  expect(await auditedRemoteMcpCall(call, upstream)).toEqual(result);
  expect(h.sign).toHaveBeenCalledTimes(2);
  const [requested, outcome] = h.sign.mock.calls.map(([value]) => value);
  for (const row of [requested, outcome]) {
    expect(row).toMatchObject({
      subjectDid: call.actingForDid, type: 'connector.external-mcp',
      contextId: call.connectionId, contextType: 'remote-mcp', payload: call,
    });
    expect(Number.isNaN(Date.parse(row.payload.occurredAt))).toBe(false);
  }
  expect(requested.payload.phase).toBe('requested');
  expect(requested.payload).not.toHaveProperty('responseHash');
  expect(outcome.payload).toMatchObject({
    phase: 'outcome', outcome: 'succeeded', requestId: requested.payload.requestId,
    status: 200, responseHash: digest(bytes), responseSize: bytes.length, responseComplete: true,
  });
  expect(JSON.stringify(outcome)).not.toContain('"content"');
  expect(h.insert.mock.calls.every(([row]) => row.signature === 'signed')).toBe(true);
});
it.each(['sign', 'insert'])('refuses before any egress when requested %s fails, without leaking the exception', async failure => {
  h[failure].mockRejectedValueOnce(new Error(randomBytes(32).toString('hex')));
  const upstream = vi.fn(serve);
  await expect(auditedRemoteMcpCall(call, upstream)).rejects.toMatchObject({
    status: 503, message: 'Remote MCP call record unavailable',
  });
  expect(upstream).not.toHaveBeenCalled();
  expect(h.sign).toHaveBeenCalledTimes(1);
});
it.each(['sign', 'insert'])('withholds the result with no replay or third record when outcome %s fails', async failure => {
  const upstream = vi.fn(async evidence => {
    h[failure].mockRejectedValueOnce(new Error(randomBytes(32).toString('hex')));
    return serve(evidence);
  });
  await expect(auditedRemoteMcpCall(call, upstream)).rejects.toMatchObject({ status: 503 });
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(h.sign).toHaveBeenCalledTimes(2);
});
it('records transport failure without inventing response bytes or storing raw exceptions', async () => {
  const marker = randomBytes(32).toString('hex');
  await expect(auditedRemoteMcpCall(call, async () => { throw new Error(marker); })).rejects.toThrow();
  expect(h.sign.mock.calls[1][0].payload).toMatchObject({
    phase: 'outcome', outcome: 'unavailable', status: null,
    responseHash: null, responseSize: 0, responseComplete: false,
  });
  expect(JSON.stringify(h.sign.mock.calls)).not.toContain(marker);
});
it('refuses even when the failure outcome cannot be persisted', async () => {
  await expect(auditedRemoteMcpCall(call, async () => {
    h.insert.mockRejectedValueOnce(new Error('storage unavailable'));
    throw new Error('upstream unavailable');
  })).rejects.toMatchObject({ status: 503 });
  expect(h.sign).toHaveBeenCalledTimes(2);
});
it('hashes bytes independently of chunk boundaries, not parsed/reserialized JSON', async () => {
  for (const chunks of [[bytes], [...bytes].map(byte => Uint8Array.of(byte))]) {
    await auditedRemoteMcpCall(call, async evidence => {
      evidence.response(200);
      for (const chunk of chunks) evidence.chunk(chunk);
      evidence.complete();
      return result;
    });
  }
  const hashes = [h.sign.mock.calls[1], h.sign.mock.calls[3]].map(([row]) => row.payload.responseHash);
  expect(hashes).toEqual([digest(bytes), digest(bytes)]);
  expect(hashes[0]).not.toBe(digest(Buffer.from(JSON.stringify(JSON.parse(bytes.toString())))));
});
it('classifies tool errors and labels partial response evidence honestly', async () => {
  await auditedRemoteMcpCall(call, async evidence => {
    evidence.response(200); evidence.chunk(bytes); evidence.complete();
    return { isError: true };
  });
  expect(h.sign.mock.calls[1][0].payload.outcome).toBe('tool-error');
  await expect(auditedRemoteMcpCall(call, async evidence => {
    evidence.response(503); evidence.chunk(bytes.subarray(0, 10));
    throw new Error('stream interrupted');
  })).rejects.toThrow();
  expect(h.sign.mock.calls[3][0].payload).toMatchObject({
    responseHash: digest(bytes.subarray(0, 10)), responseSize: 10, responseComplete: false, status: 503,
  });
});
