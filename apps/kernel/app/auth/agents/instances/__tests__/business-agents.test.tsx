// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BusinessAgents from '../business-agents';

vi.mock('@imajin/config', () => ({ buildPublicUrl: () => '/chat' }));
const fetchMock = vi.fn();
const ownerDid = 'did:imajin:business';
const root = '/auth/api/agents/instances';
const template = 'example-org/existing@main:templates/agent';
let canManage: boolean;
let state: string | null;
let failure: number;
beforeEach(() => {
  canManage = true; state = 'created'; failure = 0;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async (_url, options) => {
    if (failure) return Response.json({ error: 'Not permitted' }, { status: failure });
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      state = ({ start: 'started', stop: 'stopped', destroy: null } as Record<string, string | null>)[body.action] ?? 'created';
      if (body.action === 'destroy') state = null;
      return Response.json({});
    }
    return Response.json({ ownerDid, canManage, instances: state === null ? [] : [{
      instanceId: 'inst_one', agentDid: 'did:imajin:agent', name: 'Business helper', handle: 'business-jin',
      template, target: 'owner-box', harness: 'openclaw', state, spend: { usd: 1.25, unpriced: 2 },
    }] });
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('business Agents page', () => {
  it('creates, starts, links to chat, stops and destroys with acting business pinned', async () => {
    render(<BusinessAgents ownerDid={ownerDid} />);
    expect(await screen.findByText('created')).toBeTruthy();
    expect(screen.getByText(template)).toBeTruthy();
    expect(screen.getByText(/1.2500 USD/).textContent).toContain('total incomplete');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New helper' } });
    fireEvent.change(screen.getByLabelText('Template'), { target: { value: template } });
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'owner-box' } });
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'openclaw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create instance' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(root, expect.objectContaining({
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-acting-as': ownerDid },
      body: JSON.stringify({ name: 'New helper', template, target: 'owner-box', harness: 'openclaw' }),
    })));
    await screen.findByRole('button', { name: 'Start' });
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByText('started')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open chat' }).getAttribute('href')).toBe('/chat/start?did=did%3Aimajin%3Aagent');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(await screen.findByText('stopped')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Destroy' }));
    expect(screen.getByText(/signed history and usage will be retained/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm destroy' }));
    expect(await screen.findByText('No instances yet.')).toBeTruthy();
  });
  it('lets plain members list and chat but shows no lifecycle controls', async () => {
    canManage = false;
    render(<BusinessAgents ownerDid={ownerDid} />);
    await screen.findByText('Business helper');
    expect(screen.getByRole('link', { name: 'Open chat' })).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(`${root}/overview?orgDid=${encodeURIComponent(ownerDid)}`,
      expect.not.objectContaining({ headers: expect.anything() }));
  });
  it('clears private data and controls after membership denial during polling', async () => {
    vi.useFakeTimers();
    render(<BusinessAgents ownerDid={ownerDid} />);
    await act(async () => {});
    expect(screen.getByText('Business helper')).toBeTruthy();
    failure = 403;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.queryByText('Business helper')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  });
  it('reflects externally published state without a manual refresh', async () => {
    vi.useFakeTimers();
    render(<BusinessAgents ownerDid={ownerDid} />);
    await act(async () => {});
    state = 'started';
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.getByText('started')).toBeTruthy();
  });
  it('reports refused controls without pretending state changed', async () => {
    render(<BusinessAgents ownerDid={ownerDid} />);
    await screen.findByText('created');
    failure = 403;
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Not permitted');
    expect(screen.getByText('created')).toBeTruthy();
  });
  it('requires destroy confirmation and permits cancelling', async () => {
    render(<BusinessAgents ownerDid={ownerDid} />);
    await screen.findByText('created');
    fireEvent.click(screen.getByRole('button', { name: 'Destroy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Confirm destroy' })).toBeNull();
    expect(fetchMock.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
  });
  it('denies the initial non-member view', async () => {
    failure = 403;
    render(<BusinessAgents ownerDid={ownerDid} />);
    await screen.findByRole('alert');
    expect(screen.queryByText('Business helper')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('refuses a mismatched owner response', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ownerDid: 'other', canManage: true, instances: [] }));
    render(<BusinessAgents ownerDid={ownerDid} />);
    await screen.findByRole('alert');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
