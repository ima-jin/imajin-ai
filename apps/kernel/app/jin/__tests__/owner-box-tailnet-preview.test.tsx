// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TailnetPreview } from '../../dev/owner-box-tailnet-preview/preview';
import TailnetPreviewPage from '../../dev/owner-box-tailnet-preview/page';

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('not found'); } }));
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });
it('serves only the development fixture, never a production enrollment surface', () => {
  vi.stubEnv('NODE_ENV', 'production');
  expect(() => TailnetPreviewPage()).toThrow('not found');
  vi.stubEnv('NODE_ENV', 'development');
  expect(TailnetPreviewPage().type).toBe(TailnetPreview);
});
it('renders the real seal, joined, missing-listener and owner-refused fixture states', async () => {
  render(<TailnetPreview />);
  fireEvent.click(screen.getByText('Tailnet access'));
  await screen.findByRole('form', { name: 'Seal tailnet enrollment key' });
  for (const scenario of ['joined', 'no-ssh', 'refused']) {
    fireEvent.change(screen.getByLabelText('Fixture scenario'), { target: { value: scenario } });
    fireEvent.click(screen.getByText('Tailnet access'));
    if (scenario === 'refused') {
      fireEvent.change(await screen.findByLabelText('Tailnet name (exact name shown by Tailscale)'), { target: { value: 'fixture.example' } });
      fireEvent.change(screen.getByLabelText('Tailnet auth key'), { target: { value: 'synthetic-fixture-only' } });
      fireEvent.click(screen.getByLabelText('This enrollment key applies the box tag above.'));
      fireEvent.click(screen.getByLabelText('This key is pre-authorized (pre-approved).'));
      fireEvent.click(screen.getByRole('button', { name: 'Seal tailnet key' }));
      await screen.findByText(/Sealing refused/);
    } else {
      const button = await screen.findByRole('button', { name: 'I can connect' }) as HTMLButtonElement;
      expect(button.disabled).toBe(scenario === 'no-ssh');
      if (scenario === 'joined') {
        fireEvent.click(button);
        await screen.findByText(/Passed — owner-confirmed/);
      }
    }
  }
  expect(localStorage).toHaveLength(0);
});
