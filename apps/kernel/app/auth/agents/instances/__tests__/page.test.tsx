import { beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ viewer: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/src/lib/auth/business-instances', () => ({ requireBusinessViewer: h.viewer }));
vi.mock('../business-agents', () => ({ default: () => null }));
import Page from '../page';
beforeEach(() => vi.resetAllMocks());
it('denies page-level access without embedding instance data', async () => {
  h.viewer.mockResolvedValue({ error: 'Organization membership required', status: 403 });
  const page = await Page({ searchParams: Promise.resolve({ orgDid: 'foreign' }) });
  expect(page.props.role).toBe('alert');
  expect(page.props.children).toBe('Organization membership required');
  expect(h.viewer.mock.calls[0][0].url).toContain('orgDid=foreign');
});
it('passes only the verified owner to the client', async () => {
  h.viewer.mockResolvedValue({ ownerDid: 'verified', canManage: false });
  const page = await Page({ searchParams: Promise.resolve({}) });
  expect(page.props.ownerDid).toBe('verified');
});
