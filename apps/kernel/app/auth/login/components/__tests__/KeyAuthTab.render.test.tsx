// @vitest-environment jsdom
/**
 * Smoke-render test for `KeyAuthTab`. Switching to the "paste" method
 * mounts the textarea that carries the focus-on-mount ref callback (S9379).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { randomBytes } from 'node:crypto';
import KeyAuthTab from '../KeyAuthTab';
vi.mock('@noble/ed25519', () => ({
  etc: {}, getPublicKeyAsync: async () => new Uint8Array(32), signAsync: async () => new Uint8Array(64),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('KeyAuthTab', () => {
  it('uses key lookup and persists the server-returned original stub DID after signing in', async () => {
    const onSuccess = vi.fn();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ challengeId: 'challenge', challenge: 'message', did: 'original-stub' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ did: 'original-stub' })));
    vi.stubGlobal('fetch', fetcher);
    render(<KeyAuthTab nextUrl="/connections/invite/sender/code" onMfaRequired={vi.fn()} onSuccess={onSuccess} />);
    fireEvent.click(screen.getByText('Paste Key'));
    fireEvent.change(screen.getByLabelText('Private Key (hex)'), { target: { value: randomBytes(32).toString('hex') } });
    fireEvent.click(screen.getByText('Import & Sign In'));
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledWith('original-stub'));
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ publicKey: expect.any(String) });
    expect(localStorage.getItem('imajin_did')).toBe('original-stub');
  });
  it('renders the paste-key textarea, focusing it on mount, without crashing', () => {
    render(
      <KeyAuthTab nextUrl={null} onMfaRequired={vi.fn()} onSuccess={vi.fn()} />,
    );

    fireEvent.click(screen.getByText('Paste Key'));

    const textarea = screen.getByLabelText('Private Key (hex)');
    expect(textarea).toBeDefined();
    expect(document.activeElement).toBe(textarea);
  });
});
