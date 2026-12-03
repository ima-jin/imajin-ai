// @vitest-environment jsdom
/**
 * Smoke-render test for the kernel onboard page. Choosing "Continue with
 * email" mounts the email input that carries the focus-on-mount ref
 * callback (S9379).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

const search = vi.hoisted(() => ({ value: '' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search.value),
}));

const { default: OnboardPage } = await import('../page');

function installFetch() {
  const spy = vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) } as unknown as Response));
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  search.value = '';
});

describe('OnboardPage', () => {
  it('media signup keeps login available and verifies email before keypair/profile registration, never an asset redirect', async () => {
    search.value = 'mediaShare=true&invite=media-share&redirect=%2Fconnections%2Finvite%2Fsender%2Fmedia-share';
    const spy = installFetch();
    spy.mockImplementation(async (...args: unknown[]) => new Response(JSON.stringify(args[0] === '/auth/api/onboard' ? { sent: true } : {})));
    render(<OnboardPage />);
    const login = screen.getByText('Already have an account? Sign in');
    expect(login.getAttribute('href')).toContain('next=%2Fconnections%2Finvite');
    expect(screen.queryByText('Create identity')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Email address'), { target: { value: 'invite@example.test' } });
    fireEvent.click(screen.getByText('Send verification email'));
    await screen.findByText('Check your email');
    const call = spy.mock.calls.find(args => args[0] === '/auth/api/onboard')!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body.inviteCode).toBe('media-share');
    expect(body.redirectUrl).toContain('/auth/register?invite=media-share');
    expect(body.redirectUrl).not.toContain('/media/api/assets/');
  });
  it('renders a human sentence, code and response correlation id after an invite onboard fails', async () => {
    search.value = 'emailOnly=true&invite=test-invite';
    const spy = installFetch();
    spy.mockImplementation(async (...args: unknown[]) => args[0] === '/auth/api/onboard'
      ? new Response(JSON.stringify({ code: 'ONBOARD_EMAIL_DELIVERY_FAILED' }), {
        status: 502, headers: { 'x-correlation-id': 'cor_ui_failure' },
      })
      : new Response('{}', { status: 401 }));
    render(<OnboardPage />);
    fireEvent.change(screen.getByPlaceholderText('Email address'), { target: { value: 'invite@example.test' } });
    fireEvent.click(screen.getByText('Send verification email'));
    const error = await screen.findByRole('alert');
    expect(error.textContent).toContain('We could not send your verification email.');
    expect(error.textContent).toContain('ONBOARD_EMAIL_DELIVERY_FAILED');
    expect(error.textContent).toContain('cor_ui_failure');
    expect(error.textContent).not.toContain('Something went wrong');
  });
  it.each([900, 86400])('shows check your email for pending audit and server lifetime %s', async seconds => {
    search.value = 'emailOnly=true&invite=test-invite';
    const spy = installFetch();
    spy.mockImplementation(async (...args: unknown[]) => new Response(JSON.stringify(args[0] === '/auth/api/onboard'
      ? { sent: true, audit: 'pending', expiresInSeconds: seconds } : {})));
    render(<OnboardPage />);
    fireEvent.change(screen.getByPlaceholderText('Email address'), { target: { value: 'invite@example.test' } });
    fireEvent.click(screen.getByText('Send verification email'));
    expect(await screen.findByText('Check your email')).toBeDefined();
    expect(screen.getByText(`Link expires in ${seconds === 86400 ? '24 hours' : '15 minutes'}.`)).toBeDefined();
  });
  it('email delivery opens verification rather than minting a new keypair DID', async () => {
    search.value = 'emailOnly=true&invite=media-share';
    installFetch();
    render(<OnboardPage />);
    expect(screen.getByPlaceholderText('Email address')).toBeDefined();
    expect(screen.queryByText('Create identity')).toBeNull();
    fireEvent.click(screen.getByText('← Back'));
    await screen.findByText('Continue with email');
    expect(screen.queryByText('Create identity')).toBeNull();
  });
  it('reveals the email input and focuses it on mount, without crashing', async () => {
    installFetch();

    render(<OnboardPage />);

    fireEvent.click(await screen.findByText('Continue with email'));

    const input = screen.getByPlaceholderText('Email address');
    expect(input).toBeDefined();
    expect(document.activeElement).toBe(input);
  });
});
