// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AgentLifecycleControls from '../agent-lifecycle-controls';

const DID = 'did:imajin:agent';
const endpoint = `/auth/api/agents/${encodeURIComponent(DID)}`;
const fetchMock = vi.fn();
const changed = vi.fn().mockResolvedValue(undefined);
const available = { revoked: false, hardDeleteAllowed: true, deleteUnavailableReason: null };
const unavailable = 'Delete unavailable: this agent has authentication or signed history. Revoke it to release its handle; its DID and history are retained.';
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockResolvedValue(Response.json(available));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const mount = () => render(<AgentLifecycleControls did={DID} onChanged={changed} />);
describe('agent lifecycle controls', () => {
  it.each(['revoke', 'hard'] as const)('confirms %s and refreshes only after success', async mode => {
    mount();
    fireEvent.click(await screen.findByText(mode === 'hard' ? 'Delete permanently' : 'Revoke agent'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText(mode === 'hard'
      ? 'Permanently delete this never-used agent? This cannot be undone.'
      : 'Revoke this agent and release its handle? Its DID and signed history will be retained.')).toBeTruthy();
    fetchMock.mockResolvedValueOnce(Response.json({ deleted: true }));
    fireEvent.click(screen.getByText('Confirm'));
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenLastCalledWith(`${endpoint}${mode === 'hard' ? '?mode=hard' : ''}`, {
      method: 'DELETE', credentials: 'include',
    });
  });
  it('shows why delete is missing for history-bearing agents while retaining revoke', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...available, hardDeleteAllowed: false, deleteUnavailableReason: unavailable }));
    mount();
    expect(await screen.findByText(unavailable)).toBeTruthy();
    expect(screen.queryByText('Delete permanently')).toBeNull();
    expect(screen.getByText('Revoke agent')).toBeTruthy();
  });
  it('shows retained revoked state without offering another revoke', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ revoked: true, hardDeleteAllowed: false, deleteUnavailableReason: unavailable }));
    mount();
    expect(await screen.findByText('Revoked — handle released. DID and history retained.')).toBeTruthy();
    expect(screen.queryByText('Revoke agent')).toBeNull();
  });
  it('cancels without sending a destructive request', async () => {
    mount();
    fireEvent.click(await screen.findByText('Delete permanently'));
    fireEvent.click(screen.getByText('Cancel'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Delete permanently')).toBeTruthy();
  });
  it('renders a stale-eligibility 409 and does not report success', async () => {
    mount();
    fireEvent.click(await screen.findByText('Delete permanently'));
    fetchMock.mockResolvedValueOnce(Response.json({ error: unavailable }, { status: 409 }));
    fireEvent.click(screen.getByText('Confirm'));
    expect((await screen.findByRole('alert')).textContent).toBe(unavailable);
    expect(changed).not.toHaveBeenCalled();
  });
  it.each(['network', 'http'])('fails closed when eligibility is unavailable (%s)', async failure => {
    if (failure === 'network') fetchMock.mockRejectedValueOnce(new Error('offline'));
    else fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
    mount();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Delete permanently')).toBeNull();
    expect(screen.queryByText('Revoke agent')).toBeNull();
  });
  it('reports a network failure during deletion', async () => {
    mount();
    fireEvent.click(await screen.findByText('Delete permanently'));
    fetchMock.mockRejectedValueOnce(new Error('Connection unavailable'));
    fireEvent.click(screen.getByText('Confirm'));
    expect((await screen.findByRole('alert')).textContent).toBe('Connection unavailable');
    expect(changed).not.toHaveBeenCalled();
  });
});
