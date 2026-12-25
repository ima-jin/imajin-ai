import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ unsafe: vi.fn(), end: vi.fn() }));
vi.mock('../src/reaper-client', () => ({ createReaperClient: () => mocks }));
import { KERNEL_ACTIVITY_SQL, sampleKernelActivity } from '../src/lane-activity';

beforeEach(() => { vi.resetAllMocks(); });

it('samples only same-user/database kernel connections through an independent socket and redacts SQL', async () => {
  mocks.unsafe.mockResolvedValue([{
    pid: 5, application_name: 'kernel:dfos-emit:1', state: 'active',
    wait_event_type: 'Lock', wait_event: 'transactionid', hold_ms: '123',
    query: "SELECT 'private-parameter-marker', 123",
  }]);
  const sample = await sampleKernelActivity('postgres://localhost/fixture');
  expect(mocks.unsafe).toHaveBeenCalledWith(KERNEL_ACTIVITY_SQL);
  expect(KERNEL_ACTIVITY_SQL).toContain('datname = current_database() AND usename = current_user');
  expect(KERNEL_ACTIVITY_SQL).toContain("application_name LIKE 'kernel:%'");
  expect(KERNEL_ACTIVITY_SQL).toContain('pid <> pg_backend_pid()');
  expect(KERNEL_ACTIVITY_SQL).toContain('LIMIT 10');
  expect(sample).toEqual([{
    pid: 5, applicationName: 'kernel:dfos-emit:1', state: 'active',
    waitEventType: 'Lock', waitEvent: 'transactionid', holdMs: 123, fingerprint: expect.stringMatching(/^[a-f0-9]{16}$/),
  }]);
  expect(JSON.stringify(sample)).not.toContain('private-parameter-marker');
  expect(mocks.end).toHaveBeenCalledWith({ timeout: 1 });
});

it('closes the diagnostic socket on failure without turning errors into a logged sample', async () => {
  mocks.unsafe.mockRejectedValue(new Error('private-marker'));
  await expect(sampleKernelActivity('postgres://localhost/fixture')).rejects.toThrow('private-marker');
  expect(mocks.end).toHaveBeenCalledOnce();
});
