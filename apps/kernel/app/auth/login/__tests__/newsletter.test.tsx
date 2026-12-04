// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import LoginPage from '../page';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('../components/KeyAuthTab', () => ({ default: () => null }));
vi.mock('../components/PasswordAuthTab', () => ({ default: () => null }));
vi.mock('../components/MfaGate', () => ({ default: () => null }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });
describe('public newsletter embedded in login', () => {
  it('waits for a scoped token then submits the same guard fields as subscribe', async () => {
    const fetcher = vi.fn().mockImplementation(async (url: string) => url.startsWith('/api/form-token')
      ? Response.json({ token: 'signed-newsletter-token' })
      : Response.json({ success: true, message: 'Request received' }));
    vi.stubGlobal('fetch', fetcher);
    render(<LoginPage />);
    const submit = screen.getByRole('button', { name: 'Subscribe' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.change(screen.getByPlaceholderText('Email for updates'), { target: { value: 'person@example.com' } });
    fireEvent.click(submit);
    await screen.findByText('Request received');
    const call = fetcher.mock.calls.find(([url]) => url.endsWith('/api/subscribe'));
    expect(JSON.parse(call![1].body)).toEqual({
      email: 'person@example.com', source: 'login-page', website: '', formToken: 'signed-newsletter-token',
    });
  });
});
