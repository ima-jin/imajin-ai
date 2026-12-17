// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AgentKeysPanel, type AgentKeysData } from '../agent-keys-panel';
import { AgentKeysSection } from '@/app/auth/connectors/components/AgentKeysSection';
import { AgentIdentityCard, type OperatorIdentityCard } from '../agent-identity-card';

const acting = vi.hoisted(() => ({ headers: {} as Record<string, string> }));
vi.mock('@imajin/ui/server', () => ({ getActingAsHeaders: () => acting.headers }));
vi.mock('../box-claim-control', () => ({ BoxClaimControl: () => null }));
const agent = 'did:imajin:agent';
const org = 'did:imajin:org';
const at = '2026-12-16T18:00:00.000Z';
function data(principalDid = org): AgentKeysData {
  return {
    agentDid: agent, principalDid,
    own: [{ provider: 'anthropic', status: 'ready', history: [{ action: 'sealed', at }] }],
    org: { did: org, keys: [{ provider: 'anthropic', status: 'loaded', loadedAt: at }] },
    turns: ['speaker_personal', 'agent_own', 'speaker_org_grant', 'org', null].map((keySource, index) => ({
      id: `usage-${index}`, turnId: `turn-${index}`, provider: 'anthropic', keySource,
      speakerDid: index < 3 ? 'did:imajin:speaker' : null,
      speakerReferenceId: index < 3 ? `msg-${index}` : null, createdAt: at,
    })),
  };
}
const card: OperatorIdentityCard = {
  name: 'Org agent',
  identity: { did: agent, handle: 'agent', kind: 'agent', tier: 'established', actAs: org },
  connectors: [], usableModels: [],
};
function install(body = data()) {
  const mock = vi.fn().mockResolvedValue(Response.json(body));
  vi.stubGlobal('fetch', mock);
  return mock;
}
async function openPanel() {
  const panel = await screen.findByRole('region', { name: `Keys for ${agent}` });
  const disclosure = panel.querySelector('details')!;
  act(() => { disclosure.open = true; });
  return panel;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); acting.headers = {}; });

describe('Keys panel', () => {
  it.each(['did:imajin:personal', org])('renders plain-language resolution and recorded attribution as %s', async principal => {
    const mock = install(data(principal));
    acting.headers = principal === org ? { 'X-Acting-As': org } : {};
    render(<AgentKeysPanel agentDid={agent} />);
    const panel = await openPanel();
    expect(panel.textContent).toContain("speaker's personal key → the agent's own key → the speaker's grant on the org key → the org key");
    expect(panel.textContent).toContain("Turns with no human speaker (cron, heartbeat) use the agent's own key, then the org's.");
    expect(panel.textContent).toContain(`Viewing as: ${principal}`);
    expect(panel.textContent).toContain("Agent's own key: sealed");
    expect(panel.textContent).toContain('anthropic · loaded');
    for (const source of ['speaker_personal', 'agent_own', 'speaker_org_grant', 'org']) {
      expect(within(panel).getByText(new RegExp(`keySource: ${source}$`))).toBeDefined();
    }
    expect(panel.textContent).toContain('Speaker: did:imajin:speaker');
    expect(panel.textContent).toContain('Speaker: No human speaker (cron, heartbeat)');
    expect(panel.textContent).toContain('Speaker: Not recorded');
    expect(panel.textContent).toContain('Speaker reference: msg-0');
    expect(within(panel).queryByRole('button', { name: /reveal|copy/i })).toBeNull();
    expect(mock.mock.calls[0][1].headers).toEqual(acting.headers);
  });
  it.each([{}, { 'X-Acting-As': org }])('POSTs write-only input, clears it immediately, and never parses a mutation echo: %j', async headers => {
    acting.headers = headers;
    const mock = install();
    render(<AgentKeysPanel agentDid={agent} />);
    await openPanel();
    const input = screen.getByLabelText('Agent key') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('new-password');
    fireEvent.change(input, { target: { value: 'example' } });
    fireEvent.change(screen.getByLabelText('Model ID (optional)'), { target: { value: 'model-one' } });
    const json = vi.fn();
    mock.mockResolvedValueOnce({ ok: true, json });
    fireEvent.submit(input.closest('form')!);
    expect(input.value).toBe('');
    await waitFor(() => expect(mock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const [url, init] = mock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(url).toBe(`/jin/api/agents/${encodeURIComponent(agent)}/keys`);
    expect(url).not.toContain('example');
    expect(init.headers).toEqual({ ...headers, 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({ provider: 'anthropic', token: 'example', modelId: 'model-one' });
    expect(json).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('example');
  });
  it('removes by provider only, keeping material out of the request', async () => {
    const mock = install();
    render(<AgentKeysPanel agentDid={agent} />);
    const panel = await openPanel();
    const absent = data();
    absent.own[0].status = 'absent';
    mock.mockResolvedValue(Response.json(absent));
    fireEvent.click(screen.getByRole('button', { name: 'Remove agent key' }));
    await waitFor(() => expect(mock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true));
    const [, init] = mock.mock.calls.find(([, init]) => init?.method === 'DELETE')!;
    expect(JSON.parse(init.body)).toEqual({ provider: 'anthropic' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove agent key' })).toBeNull());
    expect(panel.querySelector('details')?.open).toBe(true);
    expect(panel.textContent).toContain("Agent's own key: absent");
  });
  it.each(['http', 'network'])('reports %s mutation failure generically without consuming private errors', async failure => {
    const mock = install();
    render(<AgentKeysPanel agentDid={agent} />);
    await openPanel();
    if (failure === 'http') mock.mockResolvedValueOnce({ ok: false, json: () => { throw new Error('private'); } });
    else mock.mockRejectedValueOnce(new Error('private'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove agent key' }));
    await screen.findByRole('status');
    expect(document.body.textContent).not.toContain('private');
    expect((screen.getByRole('button', { name: 'Remove agent key' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('clears pasted input and prior metadata when acting identity changes', async () => {
    const mock = install();
    render(<AgentKeysPanel agentDid={agent} />);
    await openPanel();
    fireEvent.change(screen.getByLabelText('Agent key'), { target: { value: 'example' } });
    acting.headers = { 'X-Acting-As': 'did:imajin:other-org' };
    mock.mockResolvedValue(new Response(null, { status: 403 }));
    fireEvent(globalThis, new Event('imajin:acting-as-changed'));
    await waitFor(() => expect(screen.queryByLabelText('Agent key')).toBeNull());
    expect(screen.queryByText(/Viewing as/)).toBeNull();
  });
  it.each([401, 403])('hides controls and metadata on %s', async status => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
    const { container } = render(<AgentKeysPanel agentDid={agent} />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
  it.each([null, {}, { own: [] }])('rejects malformed projection case %#', async body => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)));
    render(<AgentKeysPanel agentDid={agent} />);
    await screen.findByRole('alert');
    expect(screen.queryByLabelText('Agent key')).toBeNull();
  });
  it('shows absent, pending and unknown-source states without asserting access', async () => {
    const body = data();
    body.own[0].status = 'pending-grant';
    body.own[0].history = [];
    body.org = { did: null, keys: [] };
    body.turns[0].keySource = 'unknown-future-source';
    install(body);
    render(<AgentKeysPanel agentDid={agent} />);
    const panel = await openPanel();
    expect(panel.textContent).toContain('pending-grant');
    expect(panel.textContent).toContain('No organization binding');
    expect(panel.textContent).toContain('No loaded org inference key recorded');
    expect(panel.textContent).toContain('No custody events recorded');
    expect(panel.textContent).toContain('Not recorded · keySource: unknown-future-source');
  });
  it('shows empty states and omits removal for an absent key', async () => {
    const body = data();
    body.own[0].status = 'absent'; body.turns = [];
    install(body);
    render(<AgentKeysPanel agentDid={agent} />);
    await openPanel();
    expect(screen.queryByRole('button', { name: 'Remove agent key' })).toBeNull();
    expect(screen.getByText('No recent turns recorded.')).toBeDefined();
  });
  it('mounts the same Keys control inside the existing /jin agent card', async () => {
    install();
    render(<AgentIdentityCard card={card} />);
    const panel = await openPanel();
    expect(panel.closest('article')?.getAttribute('aria-label')).toBe('Identity card for Org agent');
  });
});

describe('existing connectors surface', () => {
  it.each(['did:imajin:personal', org])('discovers acting-principal agents and filters the same panel by provider: %s', async principal => {
    acting.headers = principal === org ? { 'X-Acting-As': org } : {};
    const body = data(principal);
    body.own.push({ provider: 'gemini', status: 'absent', history: [] });
    const mock = vi.fn(async (url: string) => Response.json(url.startsWith('/infer/')
      ? { principalDid: principal, cards: [card] } : body));
    vi.stubGlobal('fetch', mock);
    render(<AgentKeysSection provider="anthropic" />);
    await openPanel();
    expect(screen.getByRole('region', { name: 'Agent keys' })).toBeDefined();
    expect(screen.getByText('Org agent')).toBeDefined();
    expect(screen.getAllByLabelText('Agent key')).toHaveLength(1);
    expect(screen.queryByText('gemini')).toBeNull();
    expect(mock.mock.calls[0][0]).toBe('/infer/v1/self?agents=1');
  });
});
