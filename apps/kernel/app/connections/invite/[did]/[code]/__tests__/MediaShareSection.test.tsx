// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MediaShareSection } from '../MediaShareSection';
import InvitePage from '../page';

beforeEach(() => {
  Object.defineProperty(window, 'location', { value: { href: '' }, writable: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('media share landing', () => {
  it.each([true, false])('renders the current availability without content (available=%s)', async available => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ mediaShare: { available }, note: 'Shared “Letter” (text/markdown)', used: true }),
    }));
    render(await InvitePage({ params: Promise.resolve({ did: 'sender', code: 'code' }) }));
    expect(screen.getByRole('heading').textContent).toContain(available ? 'shared with you' : 'no longer shared');
    expect(screen.queryByRole('button')).toBe(available ? screen.getByRole('button') : null);
    expect(screen.queryByText('Invite Already Used')).toBeNull();
  });
  it('routes a sessionless 401 to signup, never to the asset, with sign-in available', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false, status: 401, json: async () => ({ redirectUrl: '/auth/onboard?invite=abc&mediaShare=true' }),
    }));
    render(<MediaShareSection code="abc" loginUrl="/auth/login?next=invite" />);
    expect(screen.getByText('Already have an account? Login').getAttribute('href')).toBe('/auth/login?next=invite');
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(window.location.href).toBe('/auth/onboard?invite=abc&mediaShare=true'));
  });
  it('continues only after successful server authorization', async () => {
    let finish!: (value: unknown) => void;
    const fetcher = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    vi.stubGlobal('fetch', fetcher);
    render(<MediaShareSection code="abc" loginUrl="/auth/login" />);
    expect(screen.getByText('The sender will see when you open this.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
    finish({ ok: true, json: async () => ({ redirectUrl: '/media/api/assets/letter' }) });
    await waitFor(() => expect(window.location.href).toBe('/media/api/assets/letter'));
    expect(fetcher).toHaveBeenCalledWith('/connections/api/invites/abc/accept', {
      method: 'POST', credentials: 'include', headers: { 'x-media-open-disclosure': 'v1' },
    });
  });
  it.each([403, 410, 503])('does not navigate after a %s refusal', async status => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false, status, json: async () => ({ error: 'This asset is no longer shared' }),
    }));
    render(<MediaShareSection code="abc" loginUrl="/auth/login" />);
    fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('alert')).textContent).toContain('no longer shared');
    expect(window.location.href).toBe('');
  });
  it('handles network failure and a missing server error message', async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    vi.stubGlobal('fetch', fetcher);
    render(<MediaShareSection code="abc" loginUrl="/auth/login" />);
    fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('alert')).textContent).toContain('Network error');
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Unable to open'));
  });
});
