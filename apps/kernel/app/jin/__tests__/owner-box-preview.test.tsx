// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { OwnerBoxPreview } from '../../dev/owner-box-preview/preview';
import OwnerBoxPreviewPage from '../../dev/owner-box-preview/page';

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('not found'); } }));
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
it('guards the development-only fixture from production', () => {
  vi.stubEnv('NODE_ENV', 'production');
  expect(() => OwnerBoxPreviewPage()).toThrow('not found');
  vi.stubEnv('NODE_ENV', 'development');
  expect(OwnerBoxPreviewPage().type).toBe(OwnerBoxPreview);
});
it('uses the real card and signature for fixture success, non-owner and expiry refusals without browser credential writes', async () => {
  const liveFetch = vi.fn().mockRejectedValue(new Error('Live API calls are not part of this fixture'));
  vi.stubGlobal('fetch', liveFetch);
  const before = localStorage.getItem('imajin_keypair');
  render(<OwnerBoxPreview />);
  expect(screen.getByText(/isolated fixture API/)).toBeDefined();
  const approve = async () => {
    fireEvent.change(await screen.findByLabelText('One-time box code'), { target: { value: 'ABCDEF123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign & approve box' }));
  };
  await approve();
  expect((await screen.findByRole('status')).textContent).toContain('Box approved');
  for (const mode of ['non-owner', 'expired']) {
    fireEvent.change(screen.getByRole('combobox'), { target: { value: mode } });
    await approve();
    expect((await screen.findByRole('alert')).textContent).toContain('Approval refused');
  }
  expect(localStorage.getItem('imajin_keypair')).toBe(before);
  expect(liveFetch).not.toHaveBeenCalled();
  expect(screen.queryByRole('region', { name: 'Keys for did:imajin:preview-agent' })).toBeNull();
});
