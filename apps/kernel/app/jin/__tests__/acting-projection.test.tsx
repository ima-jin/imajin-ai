// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readActingProjection, useActingProjection } from '../acting-projection';
import { installIntervalSpy } from './panel-test-support';

function accepts(value: unknown): value is { label: string } {
  return typeof (value as { label?: unknown } | null)?.label === 'string';
}
function Projection() {
  const { data, error, refresh } = useActingProjection('/projection', 5000, accepts, 'projection-changed');
  return <><p>{data?.label ?? (error ? 'Unavailable' : 'No metadata')}</p><button onClick={refresh}>Retry</button></>;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('acting projection polling', () => {
  it('does not classify a timed-out request as an authorization denial', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async () => {
      controller.abort(new DOMException('Timed out', 'TimeoutError'));
      return Response.json({ label: 'Late metadata' });
    }));
    await expect(readActingProjection('/projection', controller.signal, accepts))
      .rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it.each([401, 403])('stops automatic reads on %s, clears stale data, and retries only after identity change or explicit retry', async status => {
    const ticks = installIntervalSpy();
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ label: 'Personal metadata' }));
    vi.stubGlobal('fetch', fetchMock);
    render(<Projection />);
    await screen.findByText('Personal metadata');
    fetchMock.mockResolvedValue(new Response(null, { status }));
    await act(async () => { ticks.forEach(tick => tick()); });
    expect(screen.queryByText('Personal metadata')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      ticks.forEach(tick => { tick(); tick(); });
      fireEvent(globalThis, new Event('focus'));
      fireEvent(globalThis, new Event('projection-changed'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fetchMock.mockResolvedValue(Response.json({ label: 'New identity metadata' }));
    fireEvent(globalThis, new Event('imajin:session-changed'));
    await screen.findByText('New identity metadata');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('keeps retrying transient service errors rather than treating them as authorization denials', async () => {
    const ticks = installIntervalSpy();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<Projection />);
    await screen.findByText('Unavailable');
    fetchMock.mockResolvedValue(Response.json({ label: 'Recovered' }));
    await act(async () => { ticks.forEach(tick => tick()); });
    expect(await screen.findByText('Recovered')).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
