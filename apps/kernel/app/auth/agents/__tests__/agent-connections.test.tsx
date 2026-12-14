// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AgentConnections, { type AgentConnectionsData } from '../agent-connections';
import { signBrokerIntent } from '../sign-broker-intent';
vi.mock('../sign-broker-intent', () => ({ signBrokerIntent: vi.fn().mockResolvedValue('signed') }));

const agent = { did: 'did:imajin:agent', handle: 'ryan-artifact-jin', name: 'Agent' };
const presence = { did: 'did:imajin:presence', handle: 'jin', name: 'Jin' };
const fetchMock = vi.fn();
const changed = vi.fn();
const data: AgentConnectionsData = { ownerDid: 'did:imajin:owner', agents: [agent, presence], connections: [] };
const mount = (input = data) => render(<AgentConnections agent={agent} data={input} onChanged={changed} />);
const choose = () => fireEvent.change(screen.getByRole('combobox'), { target: { value: presence.did } });
beforeEach(() => {
  vi.clearAllMocks();
  changed.mockResolvedValue(undefined);
  fetchMock.mockImplementation(async (url: string) => Response.json(url.endsWith('/intent')
    ? { challengeId: 'proof', message: 'message', actorDid: 'did:imajin:owner' } : { connected: true }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('agent card Connections row', () => {
  it('offers only the server-owned choices, including presence, excluding itself', () => {
    mount();
    expect(screen.getByText('Connections:')).toBeTruthy();
    expect(screen.getByText('none ·')).toBeTruthy();
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      'Connect to another agent ▾', '@jin',
    ]);
  });
  it('confirms the exact pair before writing and reloads after success', async () => {
    mount();
    choose();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog').textContent).toContain(
      "Connect @ryan-artifact-jin and @jin? Both act for you. They'll be able to DM each other. You can disconnect anytime.",
    );
    fireEvent.click(screen.getByText('Confirm'));
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledWith('/connections/api/agent-connections', {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ didA: agent.did, didB: presence.did, challengeId: 'proof', signature: 'signed' }),
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('cancels without changing any connection', () => {
    mount();
    choose();
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(['didA', 'didB'] as const)('shows the connected counterparty in either orientation (%s) and disconnects', async side => {
    const connection = side === 'didA' ? { didA: agent.did, didB: presence.did } : { didB: agent.did, didA: presence.did };
    mount({ ...data, connections: [connection] });
    expect(screen.getByText('Connected: @jin ·')).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.click(screen.getByText('Disconnect'));
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
  });
  it.each(['http', 'network', 'invalid-json'])('renders a %s failure without reporting success', async failure => {
    if (failure === 'network') fetchMock.mockRejectedValueOnce(new Error('Offline'));
    else if (failure === 'http') fetchMock.mockResolvedValueOnce(Response.json({ error: 'You must control both agent identities' }, { status: 403 }));
    else fetchMock.mockResolvedValueOnce(new Response('invalid', { status: 503 }));
    mount();
    choose();
    fireEvent.click(screen.getByText('Confirm'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(changed).not.toHaveBeenCalled();
  });
  it.each(['http', 'invalid-json'])('reports a final write failure after signing (%s)', async failure => {
    fetchMock.mockResolvedValueOnce(Response.json({ challengeId: 'proof', message: 'message' }));
    fetchMock.mockResolvedValueOnce(failure === 'http'
      ? Response.json({ error: 'Invalid owner signature' }, { status: 403 }) : new Response('invalid', { status: 503 }));
    mount();
    choose();
    fireEvent.click(screen.getByText('Confirm'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(changed).not.toHaveBeenCalled();
  });
  it('never submits a mutation when the owner signing key is unavailable', async () => {
    vi.mocked(signBrokerIntent).mockRejectedValueOnce(new Error('Signing key unavailable'));
    mount();
    choose();
    fireEvent.click(screen.getByText('Confirm'));
    expect((await screen.findByRole('alert')).textContent).toBe('Signing key unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('handles no choices, unrelated connections and missing peer labels safely', () => {
    mount({ ownerDid: data.ownerDid, agents: [agent], connections: [
      { didA: 'did:other:a', didB: 'did:other:b' }, { didA: agent.did, didB: presence.did },
    ] });
    expect(screen.getByText(`Connected: ${presence.did} ·`)).toBeTruthy();
    expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(true);
  });
  it('uses names and then DIDs when handles are unavailable', () => {
    render(<AgentConnections agent={{ ...agent, handle: null }} data={{
      ...data, agents: [{ ...presence, handle: null, name: null }],
    }} onChanged={changed} />);
    expect(screen.getByRole('combobox').getAttribute('aria-label')).toContain('Agent');
    expect(screen.getByRole('option', { name: presence.did })).toBeTruthy();
  });
});
