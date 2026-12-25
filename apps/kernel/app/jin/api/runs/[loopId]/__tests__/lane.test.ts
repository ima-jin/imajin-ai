import { beforeEach, expect, it, vi } from 'vitest';
import { databaseLane } from '@imajin/db/server';
const mocks = vi.hoisted(() => ({ gate: vi.fn(), history: vi.fn(), target: vi.fn() }));
vi.mock('@/src/lib/jin/spend-route-gate', () => ({ gateOperator: mocks.gate }));
vi.mock('@/src/lib/loops/query', () => ({ getLoopWithHistory: mocks.history }));
vi.mock('@/src/lib/jin/session-command-authority', () => ({ resolveSessionCommandTarget: mocks.target }));
import { GET } from '../route';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.target.mockResolvedValue('did:imajin:agent');
});

it.each(['did:imajin:personal', 'did:imajin:org'])('preserves the authorized acting identity %s while assigning a foreground history lane', async did => {
  mocks.gate.mockResolvedValue({ operatorDid: did });
  mocks.history.mockImplementation(async () => {
    expect(databaseLane()).toBe('run-history');
    return { loop: { principal: did }, events: [] };
  });
  const request = new Request('https://kernel.test/jin/api/runs/one', {
    headers: { 'x-acting-as': did },
  }) as Parameters<typeof GET>[0];
  const response = await GET(request, { params: Promise.resolve({ loopId: 'one' }) });
  expect(response.status).toBe(200);
  expect(mocks.history).toHaveBeenCalledWith('one', did);
  expect(mocks.target).toHaveBeenCalledWith('one', did);
  expect(databaseLane()).toBe('request');
});

it('does not let lane attribution bypass an authority denial', async () => {
  mocks.gate.mockResolvedValue({ response: new Response(null, { status: 403 }) });
  const response = await GET(new Request('https://kernel.test/jin/api/runs/one') as Parameters<typeof GET>[0],
    { params: Promise.resolve({ loopId: 'one' }) });
  expect(response.status).toBe(403);
  expect(mocks.history).not.toHaveBeenCalled();
});
