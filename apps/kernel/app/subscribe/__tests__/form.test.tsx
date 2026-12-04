// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import SubscribeForm from '../subscribe-form';
import SubscribePage from '../page';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('from=docs') }));
vi.mock('@/src/lib/public-form-guard', () => ({ renderFormToken: async () => 'signed-render-token' }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe('subscribe shared fields', () => {
  it('renders a fresh server token and posts both hidden fields without authentication', async () => {
    const send = vi.fn().mockResolvedValue(Response.json({ success: true, message: 'Thank you — your request has been received.' }));
    vi.stubGlobal('fetch', send);
    render(await SubscribePage());
    fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'person@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    await screen.findByText('Thank you — your request has been received.');
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
      email: 'person@example.com', source: 'subscribe-docs', website: '', formToken: 'signed-render-token',
    });
    expect(screen.queryByText(/Check your inbox/)).toBeNull();
  });
  it.each(['http', 'network'])('handles %s failure without losing user input', async failure => {
    const send = failure === 'network' ? vi.fn().mockRejectedValue(new Error('offline'))
      : vi.fn().mockResolvedValue(Response.json({ error: 'Unavailable' }, { status: 503 }));
    vi.stubGlobal('fetch', send);
    render(<SubscribeForm token="rendered" />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'person@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    await screen.findByText(failure === 'network' ? 'Failed to connect. Please try again.' : 'Unavailable');
    expect((screen.getByRole('textbox', { name: 'Email' }) as HTMLInputElement).value).toBe('person@example.com');
  });
});
