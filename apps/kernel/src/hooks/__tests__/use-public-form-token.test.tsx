// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { usePublicFormToken } from '../use-public-form-token';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe('embedded form token loading', () => {
  it('fetches a no-store scoped token and aborts when unmounted', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ token: 'rendered' }));
    vi.stubGlobal('fetch', fetcher);
    const { result, unmount } = renderHook(() => usePublicFormToken('subscribe'));
    await waitFor(() => expect(result.current).toBe('rendered'));
    expect(fetcher).toHaveBeenCalledWith('/api/form-token?scope=subscribe', expect.objectContaining({ cache: 'no-store' }));
    const signal = fetcher.mock.calls[0][1].signal;
    unmount();
    expect(signal.aborted).toBe(true);
  });
  it.each(['http', 'network', 'shape', 'json'])('keeps submission disabled on %s failure', async failure => {
    const fetcher = vi.fn();
    if (failure === 'network') fetcher.mockRejectedValue(new Error('offline'));
    else if (failure === 'http') fetcher.mockResolvedValue(new Response(null, { status: 503 }));
    else if (failure === 'json') fetcher.mockResolvedValue(new Response('{'));
    else fetcher.mockResolvedValue(Response.json({ token: 42 }));
    vi.stubGlobal('fetch', fetcher);
    const { result } = renderHook(() => usePublicFormToken('subscribe'));
    await act(async () => {});
    expect(result.current).toBe('');
  });
  it('ignores a late token after unmount', async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => new Promise<Response>(resolve => { finish = resolve; })));
    const { result, unmount } = renderHook(() => usePublicFormToken('profile-register'));
    unmount();
    await act(async () => { finish(Response.json({ token: 'late' })); });
    expect(result.current).toBe('');
  });
});
