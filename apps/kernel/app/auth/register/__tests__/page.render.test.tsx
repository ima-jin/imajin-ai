// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('invite=media-share'),
}));
vi.mock('next/link', () => ({
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>,
}));
import RegisterPage from '../page';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe('media invite account creation', () => {
  it.each([false, true])('validates via the kernel invite endpoint and permits an available delivery (previously used=%s)', async used => {
    vi.stubEnv('NEXT_PUBLIC_DISABLE_INVITE_GATE', 'true');
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      fromDid: 'sender', used, mediaShare: { available: true },
    })));
    vi.stubGlobal('fetch', fetcher);
    render(<RegisterPage />);
    expect(await screen.findByText('Create Identity & Open Share')).toBeDefined();
    expect(fetcher).toHaveBeenCalledWith('/connections/api/invites/media-share', { credentials: 'include' });
    expect(screen.getByLabelText('Handle')).toBeDefined();
    expect(screen.getByLabelText('Display Name')).toBeDefined();
  });
  it('does not show signup for an unavailable media delivery even with the local invite gate disabled', async () => {
    vi.stubEnv('NEXT_PUBLIC_DISABLE_INVITE_GATE', 'true');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ used: false, mediaShare: { available: false } }))));
    render(<RegisterPage />);
    expect(await screen.findByText('This invite link is invalid or has already been used.')).toBeDefined();
    expect(screen.queryByText('Create Identity & Open Share')).toBeNull();
  });
});
