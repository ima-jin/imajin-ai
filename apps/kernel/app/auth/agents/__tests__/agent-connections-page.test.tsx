// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@imajin/config', async original => ({
  ...await original<typeof import('@imajin/config')>(), buildPublicUrlAbsolute: () => 'https://kernel.test',
}));
vi.mock('../agent-lifecycle-controls', () => ({ default: () => null }));
vi.mock('../sign-broker-intent', () => ({ signBrokerIntent: vi.fn().mockResolvedValue('signed') }));
import AgentsPage from '../page';

const agent = { did: 'did:imajin:agent', handle: 'ryan-artifact-jin', name: 'Artifact Jin',
  displayName: 'Artifact Jin', grants: [], role: 'grant', hasLegacyMembership: false };
const presence = { did: 'did:imajin:presence', handle: 'jin', name: 'Jin', subtype: 'presence' };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function installFetch(ownerDid: string, options: { stale?: boolean; unavailable?: boolean } = {}) {
  let connected = false;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/auth/api/agents/mine') return Response.json({ employeeDid: 'did:imajin:human', agents: [] });
    if (url === '/connections/api/agent-connections/intent') {
      return Response.json({ challengeId: 'proof', message: 'message', actorDid: 'did:imajin:human' });
    }
    if (url === '/auth/api/agents') return Response.json({
      agents: [agent],
      delegator: { did: ownerDid, handle: ownerDid.endsWith('org') ? 'artifact' : 'ryan', name: 'Owner',
        actorDid: 'did:imajin:human', isOrganization: ownerDid.endsWith('org') },
    });
    if (url === '/auth/api/session') return Response.json({ did: 'did:imajin:human', handle: 'personal-only' });
    if (url === '/connections/api/agent-connections') {
      if (init?.method === 'POST') { connected = true; return Response.json({ connected: true }, { status: 201 }); }
      if (options.unavailable) return new Response(null, { status: 403 });
      return Response.json({
        ownerDid: options.stale ? 'did:imajin:stale' : ownerDid, agents: [agent, presence],
        connections: connected ? [{ didA: agent.did, didB: presence.did }] : [],
      });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('Your agents connection integration', () => {
  it.each(['did:imajin:human', 'did:imajin:org'])('includes presence, deduplicates cards, confirms and refreshes both directions as %s', async ownerDid => {
    const fetchMock = installFetch(ownerDid);
    render(<AgentsPage />);
    const controls = await screen.findAllByRole('combobox', { name: /to another agent/ });
    expect(controls).toHaveLength(2);
    const row = screen.getByRole('region', { name: 'Connections for @ryan-artifact-jin' });
    fireEvent.change(within(row).getByRole('combobox'), { target: { value: presence.did } });
    fireEvent.click(within(row).getByRole('button', { name: 'Confirm' }));
    await screen.findByText('Connected: @jin ·');
    expect(screen.getByText('Connected: @ryan-artifact-jin ·')).toBeTruthy();
    const call = fetchMock.mock.calls.find(([url, init]) => url === '/connections/api/agent-connections' && init?.method === 'POST');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      didA: agent.did, didB: presence.did, challengeId: 'proof', signature: 'signed',
    });
    expect(screen.queryByText(/personal-only/)).toBeNull();
  });
  it.each([{ stale: true }, { unavailable: true }])('does not expose stale or unauthorized broker data: %j', async options => {
    installFetch('did:imajin:org', options);
    render(<AgentsPage />);
    await waitFor(() => expect(screen.queryByText('Loading agents…')).toBeNull());
    expect(screen.queryByRole('region', { name: 'Connections for @ryan-artifact-jin' })).toBeNull();
    expect(screen.queryByText('@jin')).toBeNull();
  });
});
