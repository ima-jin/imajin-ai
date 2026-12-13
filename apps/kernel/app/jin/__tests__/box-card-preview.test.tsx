// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BoxCardPreview } from '../../dev/box-card-preview/preview';
import PreviewPage from '../../dev/box-card-preview/page';

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('not found'); } }));
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

it.each(['production', 'test'])('does not expose a fictional card in %s', mode => {
  vi.stubEnv('NODE_ENV', mode);
  expect(() => PreviewPage()).toThrow('not found');
});
it('renders development-only examples and exercises actual claim/redeploy controls on fictional transports', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  render(PreviewPage());
  expect(screen.getByRole('article')).toBeDefined();
  const select = screen.getByLabelText('Observation scenario');
  fireEvent.change(select, { target: { value: 'stale' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Request install / redeploy' })[0]);
  await screen.findByText(/Waiting for a signed template declaration/);
  expect((select as HTMLSelectElement).value).toBe('redeploy');
  fireEvent.change(select, { target: { value: 'claim' } });
  const input = await screen.findByLabelText('One-time box code');
  fireEvent.change(input, { target: { value: 'ABCDEF123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign & approve box' }));
  expect(await screen.findByText(/Approved; waiting for the box-encrypted exchange/)).toBeDefined();
  expect((select as HTMLSelectElement).value).toBe('waiting');
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getByText('Owner: did:imajin:sample-personal')).toBeDefined();
  fireEvent.change(select, { target: { value: 'fresh' } });
  await waitFor(() => expect(screen.getByText('Who: did:imajin:sample-personal')).toBeDefined());
});

it('can render the isolated fixture directly without any live fetch', () => {
  render(<BoxCardPreview />);
  expect(screen.getByText(/No live provisioning or vault access/)).toBeDefined();
});
