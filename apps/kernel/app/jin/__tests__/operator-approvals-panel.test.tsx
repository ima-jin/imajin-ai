// @vitest-environment jsdom
/**
 * Component tests for the /jin operator-approvals panel (#2059, per-source
 * renderer registry #2152): the operator-only visibility gate, the
 * empty/pending/approved render states, the Approve/Reject/Withdraw click
 * paths against `GET`/`POST /jin/api/operator-approvals`, and the
 * per-source renderer registry (default vs. skill-workshop).
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, renderHook, act, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import { crypto as authCrypto, canonicalize } from '@imajin/auth';
import { installIntervalSpy } from './panel-test-support';
import { requestApprovalsRefresh } from '../approval-anchor';
import { loadOperatorSigner } from './operator-signing-test-support';

// `useSearchParams` (#2291's proposalId deep link) needs a Next router
// context that does not exist outside the app runtime — stub it per-test,
// same pattern `usage-feed-panel.test.tsx` already uses.
const searchParamsMock = vi.hoisted(() => ({ current: new URLSearchParams() }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParamsMock.current,
}));

import { OperatorApprovalsPanel, ApprovalCardRow, useRunApprovals, canonicalizeCountersignFields } from '../operator-approvals-panel';
const commandClient = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock('../session-command-client', () => ({ prepareSignedSessionCommand: commandClient.prepare }));

interface ApprovalFixture {
  proposalId: string;
  source: string;
  kind: string;
  summary: string;
  keysTouched: string[];
  detail: Record<string, unknown> | null;
  bridgeVerified?: boolean;
  status: 'pending' | 'approved' | 'denied' | 'withdrawn' | 'applied' | 'expired';
  decision: null;
  /** Post-exec outcome follow-up (#2221 exec.command; #2293 github approvedUntil/ownerAuthorization). */
  outcome?: Record<string, unknown> | null;
  appliedAt: string | null;
  createdAt: string;
  sessionBinding?: { loopId: string; principalDid: string; agentDid: string; approvalId: string } | null;
  sessionOutcome?: { commandId: string; outcome: 'completed' | 'failed'; at: string; reason?: string } | null;
}

describe('registered-app restoration approval', () => {
  it('shows the legacy absence and recorded revoked_at in Inbox before signing', async () => {
    installFetch([{ isOperator: true, approvals: [approval({
      source: 'apps', kind: 'apps:reinstate', summary: 'Restore legacy app',
      detail: { appId: 'app_legacy', appDid: 'did:imajin:legacy-app', revocationId: null,
        revokedAt: '2026-12-04T17:37:00.000Z', revocationNote: 'legacy revocation, no signed record' },
    })] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByText('Reinstates revoke · legacy revocation, no signed record')).toBeDefined();
    expect(screen.getByText('Revoked at · 2026-12-04T17:37:00.000Z')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Sign restoration' })).toBeDefined();
  });
  it('shows the revoke pairing and signs restoration, never provisioning', async () => {
    installFetch([{ isOperator: true, approvals: [approval({
      source: 'apps', kind: 'apps:reinstate', summary: 'Restore registered app Fixture',
      detail: { appId: 'app_fixture', appDid: 'did:imajin:fixture-app', revocationId: 'att_fixture_revoke' },
    })] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByRole('button', { name: 'Sign restoration' })).toBeDefined();
    expect(screen.getByText('Reinstates revoke · att_fixture_revoke')).toBeDefined();
    expect(screen.getByText('App DID · did:imajin:fixture-app')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve & provision' })).toBeNull();
  });
});

describe('signed degraded bridge marker (#3020)', () => {
  const bridge = { degraded: true, reason: 'operator:approvals grant expired', fix: '/auth/agents' };
  const factories = [approval, skillWorkshopApproval, gatewayExecApproval,
    (overrides: Partial<ApprovalFixture>) => approval({ source: 'future-source', kind: 'future-source:change', ...overrides })];

  it.each(factories)('renders the renewal notice once inside each source card in personal and organization contexts', async factory => {
    for (const actAs of [null, { sessionDid: 'did:imajin:human', actingDid: 'did:imajin:org' }]) {
      const base = factory({});
      installFetch([{ isOperator: true, actAs, approvals: [{
        ...base, detail: { ...base.detail, bridge }, bridgeVerified: true,
      }] }]);
      render(<OperatorApprovalsPanel />);
      const link = await screen.findByRole('link', { name: '/auth/agents' });
      expect(link.getAttribute('href')).toBe('/auth/agents');
      expect(link.parentElement?.textContent).toBe('bridge can’t apply: renew at /auth/agents');
      expect(link.closest('[id]')).not.toBeNull();
      expect(screen.getAllByRole('link', { name: '/auth/agents' })).toHaveLength(1);
      if (actAs) expect(screen.getByTestId('act-as-locked')).toBeDefined();
      cleanup();
    }
  });

  it.each([
    undefined, null, 'degraded', [], {}, { ...bridge, degraded: false },
    { ...bridge, degraded: 'true' }, { ...bridge, reason: undefined },
    { ...bridge, fix: 'https://example.invalid' }, { ...bridge, fix: 'javascript:alert(1)' },
  ])('does not infer degradation from an absent, normal or malformed marker: %j', async marker => {
    installFetch([{ isOperator: true, approvals: [approval({ bridgeVerified: true, detail: { bridge: marker } })] }]);
    render(<OperatorApprovalsPanel />);
    await screen.findByText('Restart the gateway to load the updated plugin.');
    expect(screen.queryByRole('link', { name: '/auth/agents' })).toBeNull();
  });

  it.each([undefined, false])('does not trust a marker without server signature verification: %j', async bridgeVerified => {
    installFetch([{ isOperator: true, approvals: [approval({ bridgeVerified, detail: { bridge } })] }]);
    render(<OperatorApprovalsPanel />);
    await screen.findByText('Restart the gateway to load the updated plugin.');
    expect(screen.queryByRole('link', { name: '/auth/agents' })).toBeNull();
  });
});

describe('vault import approval renderer (#2260)', () => {
  it('shows renewal as an owner-countersigned action on the existing Inbox rail', async () => {
    installFetch([{ isOperator: false, approvals: [vaultApproval({
      kind: 'vault:renew-org-held-key', summary: 'Renew organization key',
      detail: { orgDid: 'did:imajin:artifact', provider: 'anthropic',
        previousExpiresAt: '2026-01-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z' },
    })] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByText(/Irreversible custody action/)).toBeDefined();
    expect(screen.getByText('did:imajin:artifact')).toBeDefined();
    expect(screen.getByText('2027-01-01T00:00:00Z')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDefined();
  });
  it('shows owner and consuming agent on the existing signing rail for an addressed nonoperator', async () => {
    installFetch([{ isOperator: false, approvals: [vaultApproval({
      kind: 'vault:import', summary: 'Import credential for an organization',
      detail: { ownerDid: 'did:imajin:test-org', consumerDid: 'did:imajin:test-agent', purpose: 'analysis', fingerprint: 'test-fingerprint' },
    })] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByTestId('vault-import-approval')).toBeDefined();
    expect(screen.getByText('did:imajin:test-org')).toBeDefined();
    expect(screen.getByText('did:imajin:test-agent')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDefined();
  });
});
describe('acting Inbox freshness (#2952)', () => {
  it('keeps history-only personal Inboxes accessible and fetches history only when requested', async () => {
    const historical = approval({ status: 'expired' });
    const spy = vi.fn(async (url: string) => ({
      ok: true, json: async () => ({ isOperator: false, hasHistory: true, approvals: url.includes('history=true') ? [historical] : [] }),
    }));
    vi.stubGlobal('fetch', spy);
    render(<OperatorApprovalsPanel />);
    const show = await screen.findByRole('button', { name: 'Show history' });
    expect(spy.mock.calls[0][0]).toBe('/jin/api/operator-approvals?view=acting');
    expect(screen.queryByText(historical.summary)).toBeNull();
    fireEvent.click(show);
    await screen.findByText(historical.summary);
    expect(spy.mock.calls.some(([url]) => url.includes('&history=true'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Hide history' }));
    await waitFor(() => expect(screen.queryByText(historical.summary)).toBeNull());
    expect(spy.mock.calls.at(-1)?.[0]).toBe('/jin/api/operator-approvals?view=acting');
  });
  it.each(['focus', 'imajin:acting-as-changed', 'imajin:session-changed'])('clears obsolete cards and refreshes on %s', async event => {
    const spy = installFetch([{ isOperator: true, approvals: [approval()] }]);
    const { result } = renderHook(() => useRunApprovals());
    await waitFor(() => expect(result.current.approvals).toHaveLength(1));
    spy.mockResolvedValueOnce({ ok: false, status: 403 } as Response);
    act(() => { globalThis.dispatchEvent(new Event(event)); });
    expect(result.current.approvals).toEqual([]);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.isOperator).toBe(false);
  });

  it('ignores older responses after another tab changes scope and unregisters on unmount', async () => {
    const spy = installFetch([{ isOperator: true, approvals: [approval()] }]);
    const { result, unmount } = renderHook(() => useRunApprovals());
    await waitFor(() => expect(result.current.approvals).toHaveLength(1));
    let resolveOld!: (response: Response) => void;
    spy.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
    let oldLoad!: Promise<void>;
    act(() => { oldLoad = result.current.refresh(true); });
    localStorage.setItem('imajin:acting-as', 'did:imajin:new-org');
    spy.mockResolvedValueOnce({ ok: true, json: async () => ({ isOperator: false, approvals: [] }) } as Response);
    act(() => { globalThis.dispatchEvent(new StorageEvent('storage', { key: 'imajin:acting-as' })); });
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      resolveOld({ ok: true, json: async () => ({ isOperator: true, approvals: [approval()] }) } as Response);
      await oldLoad;
    });
    expect(result.current.approvals).toEqual([]);
    expect(result.current.isOperator).toBe(false);
    const calls = spy.mock.calls.length;
    unmount();
    act(() => { globalThis.dispatchEvent(new Event('focus')); });
    expect(spy).toHaveBeenCalledTimes(calls);
  });
});
describe('shared native approval command controller', () => {
  const binding = { loopId: 'loop_native', principalDid: 'did:imajin:principal', agentDid: 'did:imajin:agent', approvalId: 'native_1' };
  const command = { type: 'session.approve', commandId: 'command_1', countersignature: { sig: 'full-wish' } };
  const nativeCard = () => gatewayExecApproval({ sessionBinding: binding });
  it('uses 44px minimum touch targets on shared native decision buttons and legacy Withdraw', async () => {
    installFetch([{ isOperator: true, approvals: [nativeCard(), approval({ status: 'approved' })] }]);
    render(<OperatorApprovalsPanel />);
    const allow = await screen.findByRole('button', { name: 'Allow once' });
    for (const button of [allow, screen.getByRole('button', { name: 'Deny' }), screen.getByRole('button', { name: 'Withdraw' })]) {
      expect(button.classList.contains('min-h-11')).toBe(true);
    }
  });

  it.each(['approved', 'denied', 'applied'] as const)('shows a bound %s decision as awaiting a signed outcome until attested', async (status) => {
    installFetch([{ isOperator: true, approvals: [gatewayExecApproval({ sessionBinding: binding, status })] }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show history' }));
    expect(await screen.findByText('Awaiting signed agent outcome')).toBeDefined();
    expect(screen.queryByText('approved — pending apply')).toBeNull();
    expect(screen.queryByText('denied')).toBeNull();
    expect(screen.queryByText('applied')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
  });
  it('accepts a fixture preparer while retaining the identical decision controller and endpoint', async () => {
    const prepare = vi.fn().mockResolvedValue(command);
    const defaultCalls = commandClient.prepare.mock.calls.length;
    const fetchSpy = installFetch([{ isOperator: true, approvals: [nativeCard()] }]);
    const { result } = renderHook(() => useRunApprovals(prepare));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(() => result.current.handleDecide(result.current.approvals[0], 'approve', 'allow-once'));
    expect(prepare).toHaveBeenCalledWith(binding.loopId, 'session.approve', { loopId: binding.loopId, approvalId: binding.approvalId, kind: 'exec' });
    expect(commandClient.prepare.mock.calls).toHaveLength(defaultCalls);
    const sent = fetchSpy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(sent?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'approve', mode: 'allow-once', sessionCommand: command }) });
  });

  it.each([
    ['Allow once', 'approve', 'session.approve', 'allow-once'],
    ['Deny', 'reject', 'session.deny', 'deny'],
  ])('uses the existing decision endpoint with the full %s wish, not generic dispatch', async (button, decision, type, mode) => {
    commandClient.prepare.mockResolvedValueOnce(command);
    const fetchSpy = installFetch([{ isOperator: true, approvals: [nativeCard()] }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: button }));
    await screen.findByText('Decision recorded — awaiting signed agent attestation.');
    expect(commandClient.prepare).toHaveBeenCalledWith(binding.loopId, type, {
      loopId: binding.loopId, approvalId: binding.approvalId, kind: 'exec',
    });
    const sent = fetchSpy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(sent?.[1]).toMatchObject({ body: JSON.stringify({ decision, mode, sessionCommand: command }) });
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/commands'))).toBe(false);
  });
  it.each(['completed', 'failed'] as const)('shows only attested %s approval resolution after receipt', async (outcome) => {
    const card = gatewayExecApproval({ status: 'approved', sessionBinding: binding, sessionOutcome: { commandId: 'command_1', outcome, at: new Date().toISOString(), reason: 'agent reason' } });
    installFetch([{ isOperator: true, approvals: [card] }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show history' }));
    expect(await screen.findByText(outcome === 'completed' ? 'Approval resolved — agent attested' : 'Approval resolution failed — agent attested')).toBeDefined();
    expect(screen.getByText('agent reason')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    expect(screen.queryByText(/awaiting signed agent attestation/)).toBeNull();
  });

  it('never posts an unsigned fallback when command wish preparation fails', async () => {
    commandClient.prepare.mockRejectedValueOnce(new Error('Signing key unavailable'));
    const fetchSpy = installFetch([{ isOperator: true, approvals: [nativeCard()] }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow once' }));
    await screen.findByText('Signing key unavailable');
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/decision'))).toBe(false);
  });

  it('renders a submitted command as awaiting attestation and never offers Withdraw', async () => {
    installFetch([{ isOperator: true, approvals: [gatewayExecApproval({ sessionBinding: binding, status: 'approved' })] }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show history' }));
    expect(await screen.findByText('Awaiting signed agent outcome')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    expect(screen.queryByText('approved — pending apply')).toBeNull();
  });

  it('allows inline and Inbox copies of the same reusable row without duplicate anchors', () => {
    const card = { ...nativeCard(), contentHash: 'hash', outcome: null };
    const props = { approval: card, onDecide: vi.fn(), onArchive: vi.fn(), busy: false, highlighted: false, decisionsLocked: false };
    const { container } = render(<><ApprovalCardRow {...props} /><ApprovalCardRow {...props} anchor={false} /></>);
    expect(container.querySelectorAll('[id]')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Allow once' })).toHaveLength(2);
  });
});

function approval(overrides: Partial<ApprovalFixture> = {}): ApprovalFixture {
  return {
    proposalId: 'opap_1',
    source: 'system-agent',
    kind: 'system-agent:restart',
    summary: 'Restart the gateway to load the updated plugin.',
    keysTouched: ['gateway.plugins.openclaw.version'],
    detail: null,
    status: 'pending',
    decision: null,
    appliedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function skillWorkshopApproval(overrides: Partial<ApprovalFixture> = {}): ApprovalFixture {
  return approval({
    proposalId: 'opap_sw_1',
    source: 'skill-workshop',
    kind: 'skill-workshop:update',
    summary: 'Update the weather-lookup skill.',
    keysTouched: [],
    detail: {
      skillName: 'weather-lookup',
      kind: 'update',
      scan: 'clean',
      description: 'Adds a 5-day forecast endpoint.',
      diffSummary: '+12 -3 lines in src/weather.ts',
    },
    ...overrides,
  });
}

function vaultApproval(overrides: Partial<ApprovalFixture> = {}): ApprovalFixture {
  return approval({
    proposalId: 'opap_vault_1',
    source: 'vault',
    kind: 'vault:mint',
    summary: 'Mint a new vault-native service key for "corpus-identity", delivered to did:imajin:corpus-bootstrap.',
    keysTouched: [],
    detail: { purpose: 'corpus-identity', requesterDid: 'did:imajin:corpus-bootstrap' },
    ...overrides,
  });
}

function accessApproval(overrides: Partial<ApprovalFixture> = {}): ApprovalFixture {
  return approval({
    proposalId: 'opap_access_1',
    source: 'access',
    kind: 'access:bearer-grant',
    summary: '"Muse Code" is asking to connect via mcp for: read my media',
    keysTouched: [],
    detail: {
      requestId: 'dgr_1',
      clientLabel: 'Muse Code',
      purpose: 'read my media',
      scopes: ['discovery:read'],
      surfaces: ['mcp'],
    },
    ...overrides,
  });
}

function appsApproval(overrides: Partial<ApprovalFixture> = {}): ApprovalFixture {
  return approval({
    proposalId: 'opap_apps_1',
    source: 'apps',
    kind: 'apps:provision',
    summary: 'Provision Dykil as a third-party app.',
    keysTouched: [],
    detail: { slug: 'dykil', displayName: 'Dykil', template: 'ima-jin/imajin-app-template' },
    ...overrides,
  });
}

function serviceScopesApproval(overrides: Partial<ApprovalFixture> = {}): ApprovalFixture {
  return approval({
    proposalId: 'opap_appscope_1',
    source: 'apps',
    kind: 'apps:service-scopes',
    summary: "App 'Tripian' requests service scopes [identity:read, identity:write]",
    keysTouched: [],
    detail: {
      appDid: 'did:imajin:CtdP4azTs7d7avoPorZSs9DMJyGkbnw8xRU8cEsooZQU',
      appName: 'Tripian',
      action: 'grant',
      scopes: ['identity:read', 'identity:write'],
      currentlyApproved: [],
    },
    ...overrides,
  });
}

function githubApproval(overrides: Partial<ApprovalFixture> = {}): ApprovalFixture {
  return approval({
    proposalId: 'opap_gh_1',
    source: 'github',
    kind: 'github:append',
    summary: 'create_issue org/repo: "Bug: widget breaks"',
    keysTouched: [],
    detail: {
      ownerDid: 'did:imajin:owner',
      agentDid: null,
      scope: 'github:write',
      riskTier: 'append',
      tool: 'github_create_issue',
      target: 'org/repo',
      argsSummary: 'create_issue org/repo: "Bug: widget breaks"',
    },
    outcome: null,
    ...overrides,
  });
}

function gatewayExecApproval(overrides: Partial<ApprovalFixture> = {}): ApprovalFixture {
  return approval({
    proposalId: 'opap_exec_1',
    source: 'gateway-exec',
    kind: 'gateway-exec:command',
    summary: 'Restart the gateway on gateway-01.',
    keysTouched: [],
    detail: {
      command: 'systemctl restart openclaw-gateway',
      host: 'gateway-01',
      cwd: '/opt/openclaw',
      agentId: 'agent_123',
      sessionKey: 'session_abc',
      requestedBy: 'did:imajin:jin-agent',
      approvalId: 'oc_approval_1',
      expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    },
    outcome: null,
    ...overrides,
  });
}

/** Installs a fetch stub: GET list responses come from `listResponses` in order; any POST decision call resolves with `decisionResponse`. */
function installFetch(
  listResponses: Array<{
    isOperator: boolean;
    approvals: ApprovalFixture[];
    /** #2359 — non-null whenever the session is acting as another identity. */
    actAs?: { sessionDid: string; actingDid: string } | null;
    reachActAsAllowed?: boolean;
  }>,
  decisionResponse: { ok: boolean; status?: number; body?: unknown } = { ok: true, body: { approval: approval({ status: 'approved' }) } },
) {
  let callIndex = 0;
  const spy = vi.fn((url: string) => {
    if (url.includes('/decision')) {
      return Promise.resolve({
        ok: decisionResponse.ok,
        status: decisionResponse.status ?? (decisionResponse.ok ? 200 : 400),
        json: async () => decisionResponse.body ?? {},
      } as unknown as Response);
    }
    const listResponse = listResponses[Math.min(callIndex, listResponses.length - 1)];
    callIndex += 1;
    return Promise.resolve({ ok: true, status: 200, json: async () => listResponse } as unknown as Response);
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

let scrollIntoViewDescriptor: PropertyDescriptor | undefined;
let clipboardDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  commandClient.prepare.mockReset();
  searchParamsMock.current = new URLSearchParams();
  scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
  clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  commandClient.prepare.mockReset();
  searchParamsMock.current = new URLSearchParams();
  if (scrollIntoViewDescriptor) {
    Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
  } else {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  }
  if (clipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'clipboard');
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('non-operator visibility (#2059 acceptance (c), per-principal Inbox #2723)', () => {
  it('shows an empty authorized organization Inbox read-only', async () => {
    installFetch([{ isOperator: false, approvals: [], actAs: {
      sessionDid: 'did:imajin:operator', actingDid: 'did:imajin:org',
    } }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByText('No actionable approvals.')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
  it('renders the Inbox for a non-operator principal who has something addressed to them (their own connector proposal)', async () => {
    installFetch([{ isOperator: false, approvals: [approval({ proposalId: 'opap_eric_1' })] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('Inbox')).toBeTruthy();
    expect(document.getElementById('approval-opap_eric_1')).not.toBeNull();
  });

  it('renders nothing at all — no header, no empty state — for a non-operator with an empty Inbox', async () => {
    const spy = installFetch([{ isOperator: false, approvals: [] }]);
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(<OperatorApprovalsPanel />));
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText('Inbox')).toBeNull();
  });

  it('renders nothing while the initial operator check is still loading', async () => {
    installFetch([{ isOperator: true, approvals: [] }]);
    await act(async () => {
      const { container } = render(<OperatorApprovalsPanel />);
      // Before the fetch resolves, isOperator is still its initial `false`.
      expect(container.firstChild).toBeNull();
    });
    expect(screen.getByText('No actionable approvals.')).toBeDefined();
  });
});

describe('deep link (#2291 phone push — opens /jin?proposalId=<id>)', () => {
  it('highlights and scrolls to the deep-linked proposal\'s card once it has loaded', async () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;
    searchParamsMock.current = new URLSearchParams('proposalId=opap_1');
    installFetch([{ isOperator: true, approvals: [approval({ proposalId: 'opap_1' }), approval({ proposalId: 'opap_2' })] }]);

    render(<OperatorApprovalsPanel />);

    await waitFor(() => expect(scrollIntoViewMock).toHaveBeenCalledTimes(1));
    const card = document.getElementById('approval-opap_1');
    expect(card).not.toBeNull();
    expect(card?.className).toContain('ring-amber-500/70');
    expect(document.getElementById('approval-opap_2')?.className).not.toContain('ring-amber-500/70');
  });

  it('does not scroll when no proposalId is present in the URL', async () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;
    installFetch([{ isOperator: true, approvals: [approval({ proposalId: 'opap_1' })] }]);

    render(<OperatorApprovalsPanel />);

    await screen.findByText('Restart the gateway to load the updated plugin.');
    expect(scrollIntoViewMock).not.toHaveBeenCalled();
  });
});

describe('operator — empty state', () => {
  it('shows the panel header and empty-state copy when there are no proposals', async () => {
    installFetch([{ isOperator: true, approvals: [] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('Inbox')).toBeDefined();
    expect(screen.getByText('No actionable approvals.')).toBeDefined();
  });
});

describe('operator — pending proposal (legacy/system-agent, default renderer)', () => {
  it('renders the summary, namespaced kind badge, keys touched, and Approve/Deny controls (#2152: normalized to system-agent:*)', async () => {
    installFetch([{ isOperator: true, approvals: [approval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('Restart the gateway to load the updated plugin.')).toBeDefined();
    expect(screen.getByText('system-agent:restart')).toBeDefined();
    expect(screen.getByText('gateway.plugins.openclaw.version')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
  });

  it('shows the server error message and does not refresh when the decision request fails', async () => {
    installFetch(
      [{ isOperator: true, approvals: [approval()] }],
      { ok: false, status: 403, body: { error: 'Only the node operator may decide this proposal' } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve' });

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    expect(await screen.findByText('Only the node operator may decide this proposal')).toBeDefined();
  });

  it('falls back to a generic error message when the failure response has no error field', async () => {
    installFetch([{ isOperator: true, approvals: [approval()] }], { ok: false, status: 500, body: {} });
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve' });

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    expect(await screen.findByText('Decision failed (500)')).toBeDefined();
  });
});

describe('operator — approved (pending-apply) proposal', () => {
  it('shows the Withdraw control instead of Approve/Deny', async () => {
    installFetch([{ isOperator: true, approvals: [approval({ status: 'approved' })] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByRole('button', { name: 'Withdraw' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
  });
});

// Approve/Reject/Withdraw share the same request/refresh shape (post the
// decision, flash "Proposal <decision>.", then show the refreshed status) —
// parameterized instead of three near-identical test bodies. The default
// renderer's Deny BUTTON LABEL is unchanged (#2152 only widens the wire
// vocabulary from 'deny' to 'reject'; decisionLabels.reject still reads
// 'Deny' for system-agent).
describe.each([
  { buttonName: 'Approve', decision: 'approve', from: approval(), to: approval({ status: 'approved' }), resultingStatusText: 'approved — pending apply' },
  { buttonName: 'Deny', decision: 'reject', from: approval(), to: approval({ status: 'denied' }), resultingStatusText: 'denied' },
  { buttonName: 'Withdraw', decision: 'withdrawn', from: approval({ status: 'approved' }), to: approval({ status: 'withdrawn' }), resultingStatusText: 'withdrawn' },
])('operator — $buttonName action', ({ buttonName, decision, from, to, resultingStatusText }) => {
  it(`posts decision=${decision} and refreshes to the new state`, async () => {
    const spy = installFetch(
      [{ isOperator: true, approvals: [from] }, { isOperator: true, approvals: [to] }],
      { ok: true, body: { approval: to } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: buttonName });

    fireEvent.click(screen.getByRole('button', { name: buttonName }));

    await waitFor(() => expect(screen.getByText(`Proposal ${decision}.`)).toBeDefined());
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[0]).toBe('/jin/api/operator-approvals/opap_1/decision');
    expect(decisionCall?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'include',
      body: JSON.stringify({ decision }),
    });
    if (decision !== 'approve') fireEvent.click(screen.getByRole('button', { name: 'Show history' }));
    await waitFor(() => expect(screen.getByText(resultingStatusText)).toBeDefined());
  });
});

// #2359: the confirm rail is self-only, so under act-as the queue still
// renders (hiding it would make the act-as state harder to notice) but
// every decision control is replaced by a line saying why.
describe('act-as read-only (#2359)', () => {
  const ACT_AS = { sessionDid: 'did:imajin:ryan-operator', actingDid: 'did:imajin:some-group' };

  it('still lists the pending proposal, with no Approve/Deny controls', async () => {
    installFetch([{ isOperator: true, approvals: [approval()], actAs: ACT_AS }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('Restart the gateway to load the updated plugin.')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
    expect(screen.getByTestId('act-as-locked')).toBeDefined();
  });

  it('names both identities in the panel-level read-only notice', async () => {
    installFetch([{ isOperator: true, approvals: [approval()], actAs: ACT_AS }]);
    render(<OperatorApprovalsPanel />);

    const notice = await screen.findByTestId('act-as-readonly-notice');
    expect(notice.textContent).toContain(ACT_AS.actingDid);
    expect(notice.textContent).toContain(ACT_AS.sessionDid);
  });

  it('replaces the Withdraw control on an approved proposal too', async () => {
    installFetch([{ isOperator: true, approvals: [approval({ status: 'approved' })], actAs: ACT_AS }]);
    render(<OperatorApprovalsPanel />);

    await screen.findByText('approved — pending apply');
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    expect(screen.getByTestId('act-as-locked')).toBeDefined();
  });

  it('locks the github TTL picker, which supplies its own pending actions', async () => {
    installFetch([{ isOperator: true, approvals: [githubApproval()], actAs: ACT_AS }]);
    render(<OperatorApprovalsPanel />);

    await screen.findByText('github:append');
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
    expect(screen.queryByRole('button', { name: '24h' })).toBeNull();
    expect(screen.getByTestId('act-as-locked')).toBeDefined();
  });

  it('leaves the controls fully intact when the session is plainly itself (actAs: null)', async () => {
    installFetch([{ isOperator: true, approvals: [approval()], actAs: null }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByRole('button', { name: 'Approve' })).toBeDefined();
    expect(screen.queryByTestId('act-as-locked')).toBeNull();
    expect(screen.queryByTestId('act-as-readonly-notice')).toBeNull();
  });
});

describe('terminal statuses', () => {
  it('shows no action controls for an applied proposal', async () => {
    installFetch([{ isOperator: true, approvals: [approval({ status: 'applied' })] }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show history' }));

    await screen.findByText('applied');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
  });

  it('shows no action controls for a denied proposal', async () => {
    installFetch([{ isOperator: true, approvals: [approval({ status: 'denied' })] }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show history' }));

    await screen.findByText('denied');
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
  });
});

describe('poll refresh', () => {
  it('registers a poll interval and silently refetches the list on each tick', async () => {
    const callbacks = installIntervalSpy();
    const spy = installFetch([
      { isOperator: true, approvals: [approval()] },
      { isOperator: true, approvals: [approval({ status: 'approved' })] },
    ]);
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve' });
    expect(spy).toHaveBeenCalledTimes(1);

    callbacks[0]();

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('approved — pending apply')).toBeDefined();
  });

  it('clears the poll interval on unmount', async () => {
    installIntervalSpy();
    installFetch([{ isOperator: true, approvals: [] }]);
    const { unmount } = render(<OperatorApprovalsPanel />);
    await screen.findByText('Inbox');

    unmount();

    expect(globalThis.clearInterval).toHaveBeenCalled();
  });
});

// #2492: the 4s flash auto-dismiss used a bare `setTimeout` that outlived the
// component — in CI it could fire after jsdom teardown (`window is not
// defined`). It must be cancelled on unmount.
describe('flash timer cleanup (#2492)', () => {
  it('cancels the pending flash auto-dismiss timer on unmount', async () => {
    installIntervalSpy();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    installFetch([{ isOperator: true, approvals: [approval()] }]);
    const { unmount } = render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve' });

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await screen.findByText('Proposal approve.');

    const flashCallIndex = setTimeoutSpy.mock.calls.findIndex(([, ms]) => ms === 4000);
    expect(flashCallIndex).toBeGreaterThanOrEqual(0);
    const flashTimerId = setTimeoutSpy.mock.results[flashCallIndex].value;

    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(flashTimerId);
  });
});

describe('network failure', () => {
  it('does not throw and stays hidden when the initial fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(<OperatorApprovalsPanel />));
    });
    expect(container.firstChild).toBeNull();
  });
});

describe('manual refresh', () => {
  it('refetches the list when the refresh button is clicked', async () => {
    const spy = installFetch([
      { isOperator: true, approvals: [] },
      { isOperator: true, approvals: [approval()] },
    ]);
    render(<OperatorApprovalsPanel />);
    await screen.findByText('No actionable approvals.');

    fireEvent.click(screen.getByRole('button', { name: '↺ refresh' }));

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Restart the gateway to load the updated plugin.')).toBeDefined();
  });
});

// #2367: the static-bearer knock form dispatches this right after staging a
// card, so the hand-off `#<anchor>` link has a target without a poll wait.
describe('refresh event (#2367)', () => {
  it('refetches the list when a sibling form requests an approvals refresh, and stops listening on unmount', async () => {
    const spy = installFetch([
      { isOperator: true, approvals: [] },
      { isOperator: true, approvals: [approval()] },
    ]);
    const { unmount } = render(<OperatorApprovalsPanel />);
    await screen.findByText('No actionable approvals.');
    expect(spy).toHaveBeenCalledTimes(1);

    requestApprovalsRefresh();

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Restart the gateway to load the updated plugin.')).toBeDefined();

    unmount();
    requestApprovalsRefresh();
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('org reset human wish', () => {
  beforeEach(loadOperatorSigner);
  const reset = () => ({ ...approval({ source: 'session-reset', kind: 'session-reset:once' }), contentHash: 'c'.repeat(64) });
  const acting = { sessionDid: 'did:imajin:human', actingDid: 'did:imajin:org' };

  it('enables only verified-controller reset cards and sends a real human signature with the acting header', async () => {
    const pair = authCrypto.generateKeypair();
    localStorage.setItem('imajin_keypair', JSON.stringify(pair));
    localStorage.setItem('imajin:acting-as', acting.actingDid);
    const spy = installFetch([{ isOperator: false, approvals: [reset(), approval()], actAs: acting, reachActAsAllowed: true }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(spy.mock.calls.some(([url]) => url.includes('/decision'))).toBe(true));
    const call = spy.mock.calls.find(([url]) => url.includes('/decision'))!;
    const request = call[1] as RequestInit;
    const sent = JSON.parse(request.body as string);
    expect(sent.operatorSignature).toBeUndefined();
    expect(sent.actorSignature.keyId).toBe(pair.publicKey);
    expect(request.headers).toMatchObject({ 'X-Acting-As': acting.actingDid });
    expect(authCrypto.verifySync(sent.actorSignature.sig, canonicalize({
      contentHash: reset().contentHash, decision: 'approve', decidedAt: sent.decidedAt,
    }), pair.publicKey)).toBe(true);
    expect(screen.getByTestId('act-as-locked')).toBeDefined();
    expect(screen.getByText(/Session reset additionally requires/)).toBeDefined();
  });

  it('keeps reset controls locked without a server-verified controller', async () => {
    installFetch([{ isOperator: false, approvals: [reset()], actAs: acting }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByTestId('act-as-locked')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it.each([null, acting])('never sends an unsigned reset in context %j', async actAs => {
    const spy = installFetch([{ isOperator: true, approvals: [reset()], actAs, reachActAsAllowed: true }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/Your own signing key is required for a session reset/)).toBeDefined();
    expect(spy.mock.calls.some(([url]) => url.includes('/decision'))).toBe(false);
  });
});

describe('operator countersignature (#2082)', () => {
  beforeEach(loadOperatorSigner);
  it('signs the decision client-side and includes operatorSignature + decidedAt when a local keypair is present', async () => {
    const { privateKey, publicKey } = authCrypto.generateKeypair();
    localStorage.setItem('imajin_keypair', JSON.stringify({ privateKey, publicKey }));

    const spy = installFetch(
      [{ isOperator: true, approvals: [approval()] }, { isOperator: true, approvals: [approval({ status: 'approved' })] }],
      { ok: true, body: { approval: approval({ status: 'approved' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve' });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    });

    await waitFor(() => expect(screen.getByText('Proposal approve.')).toBeDefined());
    await screen.findByText('approved — pending apply');
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    const sentBody = JSON.parse((decisionCall?.[1] as { body: string }).body) as {
      decision: string;
      decidedAt: string;
      operatorSignature: { keyId: string; alg: string; sig: string };
    };
    expect(sentBody.decision).toBe('approve');
    expect(typeof sentBody.decidedAt).toBe('string');
    expect(sentBody.operatorSignature).toEqual({ keyId: publicKey, alg: 'ed25519', sig: expect.stringMatching(/^[0-9a-f]{128}$/) });

  });

  it('omits operatorSignature when no local keypair is present (unchanged pre-#2082 behavior)', async () => {
    expect(localStorage.getItem('imajin_keypair')).toBeNull();

    const spy = installFetch([{ isOperator: true, approvals: [approval()] }, { isOperator: true, approvals: [approval({ status: 'approved' })] }]);
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve' });

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => expect(screen.getByText('Proposal approve.')).toBeDefined());
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'approve' }) });
  });
});

// #2693: the operator's signature covers the chosen option (github TTL,
// exec allow-once, or a decision-card letter), not just "approve".
describe('operator countersignature binds the chosen mode (#2693)', () => {
  const CONTENT_HASH = 'c'.repeat(64);
  beforeEach(loadOperatorSigner);


  async function clickAndCaptureDecision(fixture: ApprovalFixture, buttonName: string, publicKeyPair: { privateKey: string; publicKey: string }) {
    localStorage.setItem('imajin_keypair', JSON.stringify(publicKeyPair));
    const withHash = { ...fixture, contentHash: CONTENT_HASH };
    const spy = installFetch(
      [{ isOperator: true, approvals: [withHash] }, { isOperator: true, approvals: [{ ...withHash, status: 'approved' as const }] }],
      { ok: true, body: { approval: { ...withHash, status: 'approved' } } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: buttonName });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: buttonName }));
    });
    await screen.findByText('Proposal approve.');
    await screen.findByText('approved — pending apply');
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    return JSON.parse((decisionCall?.[1] as { body: string }).body) as {
      decision: string;
      mode?: string;
      decidedAt: string;
      operatorSignature: { keyId: string; sig: string };
    };
  }

  it('signs the github TTL: the signature verifies over {contentHash, decidedAt, decision, mode} and over nothing less', async () => {
    const pair = authCrypto.generateKeypair();
    const sent = await clickAndCaptureDecision(githubApproval(), '5m', pair);

    expect(sent.decision).toBe('approve');
    expect(sent.mode).toBe('5m');
    const fields = { contentHash: CONTENT_HASH, decidedAt: sent.decidedAt, decision: 'approve', mode: '5m' };
    expect(authCrypto.verifySync(sent.operatorSignature.sig, canonicalize(fields), pair.publicKey)).toBe(true);
    // The pre-#2693 shape (no mode) must NOT verify — the choice is inside the signed bytes.
    const withoutMode = { contentHash: fields.contentHash, decidedAt: fields.decidedAt, decision: fields.decision };
    expect(authCrypto.verifySync(sent.operatorSignature.sig, canonicalize(withoutMode), pair.publicKey)).toBe(false);
    // ...and a different TTL must not verify either.
    expect(authCrypto.verifySync(sent.operatorSignature.sig, canonicalize({ ...fields, mode: '24h' }), pair.publicKey)).toBe(false);
  });

  it('signs exec allow-once', async () => {
    const pair = authCrypto.generateKeypair();
    const sent = await clickAndCaptureDecision(gatewayExecApproval(), 'Allow once', pair);

    expect(sent.mode).toBe('allow-once');
    const fields = { contentHash: CONTENT_HASH, decidedAt: sent.decidedAt, decision: 'approve', mode: 'allow-once' };
    expect(authCrypto.verifySync(sent.operatorSignature.sig, canonicalize(fields), pair.publicKey)).toBe(true);
  });

  it('a decision with no mode still signs exactly the three original fields', async () => {
    const pair = authCrypto.generateKeypair();
    const sent = await clickAndCaptureDecision(approval(), 'Approve', pair);

    expect(sent.mode).toBeUndefined();
    const fields = { contentHash: CONTENT_HASH, decidedAt: sent.decidedAt, decision: 'approve' };
    expect(authCrypto.verifySync(sent.operatorSignature.sig, canonicalize(fields), pair.publicKey)).toBe(true);
  });

  it('the inlined client canonicalizer is byte-identical to the server canonicalize, with and without a mode', () => {
    const base = { contentHash: CONTENT_HASH, decidedAt: '2026-10-07T12:00:00.000Z', decision: 'approve' };
    expect(canonicalizeCountersignFields(base)).toBe(canonicalize(base));
    for (const mode of ['a', 'single', '5m', '24h', 'allow-once', 'deny', 'q"uote']) {
      expect(canonicalizeCountersignFields({ ...base, mode })).toBe(canonicalize({ ...base, mode }));
    }
  });
});

// Per-source renderer registry (#2152): a source with no registry entry
// (including 'system-agent') falls back to the default renderer above;
// 'skill-workshop' gets its own detail rendering and Apply/Reject labels.
describe('per-source renderer registry — skill-workshop', () => {
  it('renders skill name, create/update, scan status, description, and diff summary instead of the default card body', async () => {
    installFetch([{ isOperator: true, approvals: [skillWorkshopApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('weather-lookup')).toBeDefined();
    expect(screen.getByText('— update')).toBeDefined();
    expect(screen.getByText('clean')).toBeDefined();
    expect(screen.getByText('Adds a 5-day forecast endpoint.')).toBeDefined();
    expect(screen.getByText('+12 -3 lines in src/weather.ts')).toBeDefined();
    // The default renderer's own fields must not leak through for this source.
    expect(screen.queryByText('Keys touched')).toBeNull();
  });

  it('shows Apply/Reject button labels instead of the default Approve/Deny', async () => {
    installFetch([{ isOperator: true, approvals: [skillWorkshopApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByRole('button', { name: 'Apply' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
  });

  it('posts decision=approve when Apply is clicked (labels are cosmetic only — the wire vocabulary stays approve|reject)', async () => {
    const spy = installFetch(
      [{ isOperator: true, approvals: [skillWorkshopApproval()] }, { isOperator: true, approvals: [skillWorkshopApproval({ status: 'approved' })] }],
      { ok: true, body: { approval: skillWorkshopApproval({ status: 'approved' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Apply' });

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => expect(screen.getByText('Proposal approve.')).toBeDefined());
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'approve' }) });
  });

  it('falls back to the default renderer for an unregistered source', async () => {
    installFetch([{ isOperator: true, approvals: [approval({ source: 'some-future-source', kind: 'some-future-source:thing' })] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByRole('button', { name: 'Approve' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDefined();
    expect(screen.getByText('some-future-source:thing')).toBeDefined();
  });
});

// `gateway-exec` renderer (#2221): verbatim command block, host/cwd/agent
// badges, expiry countdown/expired state, and allow-once/deny-only labels.
describe('per-source renderer registry — gateway-exec', () => {
  it('renders the verbatim command block, host badge, cwd, agent and expiry without harness identifiers', async () => {
    installFetch([{ isOperator: true, approvals: [gatewayExecApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('systemctl restart openclaw-gateway')).toBeDefined();
    expect(screen.getByText('gateway-01')).toBeDefined();
    expect(screen.getByText('/opt/openclaw')).toBeDefined();
    expect(screen.getByText('agent_123')).toBeDefined();
    expect(screen.queryByText('session_abc')).toBeNull();
    expect(screen.getByText(/expires in/)).toBeDefined();
  });

  it('offers only Allow once / Deny — never a third (allow-always) button', async () => {
    installFetch([{ isOperator: true, approvals: [gatewayExecApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByRole('button', { name: 'Allow once' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: /allow.always/i })).toBeNull();
  });

  it('posts decision=approve with mode allow-once when Allow once is clicked (#2693: the choice is explicit so it can be signed)', async () => {
    const spy = installFetch(
      [{ isOperator: true, approvals: [gatewayExecApproval()] }, { isOperator: true, approvals: [gatewayExecApproval({ status: 'approved' })] }],
      { ok: true, body: { approval: gatewayExecApproval({ status: 'approved' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Allow once' });

    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));

    await waitFor(() => expect(screen.getByText('Proposal approve.')).toBeDefined());
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'approve', mode: 'allow-once' }) });
  });

  it('posts decision=reject with mode deny when Deny is clicked (#2693)', async () => {
    const spy = installFetch(
      [{ isOperator: true, approvals: [gatewayExecApproval()] }, { isOperator: true, approvals: [gatewayExecApproval({ status: 'denied' })] }],
      { ok: true, body: { approval: gatewayExecApproval({ status: 'denied' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Deny' });

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));

    await screen.findByText('Proposal reject.');
    fireEvent.click(screen.getByRole('button', { name: 'Show history' }));
    await screen.findByText('denied');
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'reject', mode: 'deny' }) });
  });

  it('shows an expired indicator and no decision controls once detail.expiresAt has passed (#2221)', async () => {
    const expired = gatewayExecApproval({
      detail: { ...gatewayExecApproval().detail, expiresAt: '2000-01-01T00:00:00.000Z' },
    });
    installFetch([{ isOperator: true, approvals: [expired] }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show history' }));
    expect(await screen.findByText('expired')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
  });

  it('renders the post-exec outcome (exit code, duration, output hash) once attached', async () => {
    const withOutcome = gatewayExecApproval({
      status: 'approved',
      outcome: { exitCode: 0, durationMs: 842, outputHash: 'a'.repeat(64) },
    });
    installFetch([{ isOperator: true, approvals: [withOutcome] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('exit 0')).toBeDefined();
    expect(screen.getByText('842ms')).toBeDefined();
    expect(screen.getByText('a'.repeat(64))).toBeDefined();
  });

  it('shows no outcome section before one is attached', async () => {
    installFetch([{ isOperator: true, approvals: [gatewayExecApproval()] }]);
    render(<OperatorApprovalsPanel />);

    await screen.findByText('systemctl restart openclaw-gateway');
    expect(screen.queryByText(/^exit /)).toBeNull();
  });
});

// `vault` renderer (#2247): mint/grant/rotate/revoke proposals raised from
// the /jin Vault section or by an agent in chat, riding this SAME approvals
// rail. Approving them is the signing event for the actual vault mutation.
describe('per-source renderer registry — vault', () => {
  it('renders the mint detail (purpose + delivered-to) and Sign/Deny controls', async () => {
    installFetch([{ isOperator: true, approvals: [vaultApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('corpus-identity')).toBeDefined();
    expect(screen.getByText('did:imajin:corpus-bootstrap')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDefined();
  });

  it('renders the grant detail (key/grant-to/one-time)', async () => {
    const grantApproval = vaultApproval({
      kind: 'vault:grant',
      detail: { did: 'did:imajin:x', grantedTo: 'did:imajin:prod-corpus', oneTime: true },
    });
    installFetch([{ isOperator: true, approvals: [grantApproval] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('did:imajin:x')).toBeDefined();
    expect(screen.getByText('did:imajin:prod-corpus')).toBeDefined();
  });

  it('renders the rotate detail', async () => {
    const rotateApproval = vaultApproval({ kind: 'vault:rotate', detail: { did: 'did:imajin:x' } });
    installFetch([{ isOperator: true, approvals: [rotateApproval] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText(/mint a replacement, grant its current consumer/)).toBeDefined();
  });

  it('shows a tier-specific button label for revoke — Withdraw', async () => {
    const revokeApproval = vaultApproval({ kind: 'vault:revoke', detail: { did: 'did:imajin:x', tier: 'withdraw' } });
    installFetch([{ isOperator: true, approvals: [revokeApproval] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByRole('button', { name: 'Withdraw' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDefined();
  });

  it('shows the dignity-warning copy only for the destroy tier', async () => {
    const destroyApproval = vaultApproval({ kind: 'vault:revoke', detail: { did: 'did:imajin:x', tier: 'destroy' } });
    installFetch([{ isOperator: true, approvals: [destroyApproval] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByRole('button', { name: 'Destroy' })).toBeDefined();
    expect(screen.getByText(/irreversible/)).toBeDefined();
  });

  it('does not show the dignity warning for withdraw/tombstone tiers', async () => {
    const tombstoneApproval = vaultApproval({ kind: 'vault:revoke', detail: { did: 'did:imajin:x', tier: 'tombstone' } });
    installFetch([{ isOperator: true, approvals: [tombstoneApproval] }]);
    render(<OperatorApprovalsPanel />);

    await screen.findByRole('button', { name: 'Tombstone' });
    expect(screen.queryByText(/irreversible/)).toBeNull();
  });

  it('posts decision=approve when Sign is clicked on a mint proposal', async () => {
    const spy = installFetch(
      [{ isOperator: true, approvals: [vaultApproval()] }, { isOperator: true, approvals: [vaultApproval({ status: 'approved' })] }],
      { ok: true, body: { approval: vaultApproval({ status: 'approved' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Sign' });

    fireEvent.click(screen.getByRole('button', { name: 'Sign' }));

    await waitFor(() => expect(screen.getByText('Proposal approve.')).toBeDefined());
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'approve' }) });
  });
});

// `access` renderer (#2252): delegate-grant bearer knocks. Approving mints
// the bearer server-side and returns its plaintext exactly once via
// `data.bearer` in the decision response — surfaced as a persistent reveal
// box, not the 4s auto-dismissing flash.
describe('per-source renderer registry — access', () => {
  it('renders the client/purpose/scopes/surfaces detail and Approve & mint bearer / Deny controls', async () => {
    installFetch([{ isOperator: true, approvals: [accessApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('Muse Code')).toBeDefined();
    expect(screen.getByText('read my media')).toBeDefined();
    expect(screen.getByText('discovery:read')).toBeDefined();
    expect(screen.getByText('mcp')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Approve & mint bearer' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDefined();
  });

  it('falls back to em-dash placeholders when scopes/surfaces are absent from detail', async () => {
    installFetch([{ isOperator: true, approvals: [accessApproval({ detail: { requestId: 'dgr_1', clientLabel: 'Muse Code', purpose: 'p' } })] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('Muse Code')).toBeDefined();
    expect(screen.getAllByText('—')).toHaveLength(2);
  });

  it('reveals the minted bearer plaintext exactly once when the decision response carries data.bearer', async () => {
    installFetch(
      [{ isOperator: true, approvals: [accessApproval()] }, { isOperator: true, approvals: [accessApproval({ status: 'approved' })] }],
      { ok: true, body: { approval: accessApproval({ status: 'approved' }), data: { bearer: 'plaintext-secret-xyz', bearerId: 'dgb_1', expiresAt: '2026-04-01T00:00:00.000Z', hardCapAt: '2026-04-15T00:00:00.000Z' } } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve & mint bearer' });

    fireEvent.click(screen.getByRole('button', { name: 'Approve & mint bearer' }));

    const revealBox = await screen.findByTestId('revealed-bearer');
    expect(within(revealBox).getByText('plaintext-secret-xyz')).toBeDefined();
    expect(within(revealBox).getByText(/Muse Code/)).toBeDefined();
  });

  it('never reveals a bearer for a reject decision (no data in the response)', async () => {
    installFetch(
      [{ isOperator: true, approvals: [accessApproval()] }, { isOperator: true, approvals: [accessApproval({ status: 'denied' })] }],
      { ok: true, body: { approval: accessApproval({ status: 'denied' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Deny' });

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));

    await waitFor(() => expect(screen.getByText('Proposal reject.')).toBeDefined());
    expect(screen.queryByTestId('revealed-bearer')).toBeNull();
  });

  it('dismisses the reveal box, copies to the clipboard, and never shows it again after dismissal', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    installFetch(
      [{ isOperator: true, approvals: [accessApproval()] }, { isOperator: true, approvals: [accessApproval({ status: 'approved' })] }],
      { ok: true, body: { approval: accessApproval({ status: 'approved' }), data: { bearer: 'plaintext-secret-xyz', bearerId: 'dgb_1', expiresAt: '2026-04-01T00:00:00.000Z' } } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve & mint bearer' });
    fireEvent.click(screen.getByRole('button', { name: 'Approve & mint bearer' }));
    await screen.findByTestId('revealed-bearer');

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await screen.findByRole('button', { name: 'Copied!' });
    expect(writeText).toHaveBeenCalledWith('plaintext-secret-xyz');

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByTestId('revealed-bearer')).toBeNull();
  });

  // #2492: dismissing the box right after Copy unmounts the banner before the
  // clipboard promise resolves; its `.then` must not arm a 2s reset timer that
  // would outlive the component (and, in tests, jsdom teardown).
  it('arms no copy-reset timer when the banner unmounts before the clipboard write resolves', async () => {
    let resolveWrite: () => void = () => undefined;
    const writeText = vi.fn(() => new Promise<void>((resolve) => { resolveWrite = resolve; }));
    Object.assign(navigator, { clipboard: { writeText } });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    installFetch(
      [{ isOperator: true, approvals: [accessApproval()] }, { isOperator: true, approvals: [accessApproval({ status: 'approved' })] }],
      { ok: true, body: { approval: accessApproval({ status: 'approved' }), data: { bearer: 'plaintext-secret-xyz', bearerId: 'dgb_1', expiresAt: '2026-04-01T00:00:00.000Z' } } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve & mint bearer' });
    fireEvent.click(screen.getByRole('button', { name: 'Approve & mint bearer' }));
    await screen.findByTestId('revealed-bearer');

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByTestId('revealed-bearer')).toBeNull();

    await act(async () => {
      resolveWrite();
    });

    expect(setTimeoutSpy.mock.calls.some(([, ms]) => ms === 2000)).toBe(false);
  });
});

// `github` renderer (#2293): folds the retired pre-#2059 confirm rail into
// this rail. Unlike every other source, pending offers FOUR buttons (No /
// Yes / 5m / 24h) instead of the generic two — the TTL choice a windowed
// approval needs — and an approved card shows a live countdown once
// `outcome.approvedUntil` is set.
describe('per-source renderer registry — github', () => {
  it('renders the args summary, tool, target, and risk tier', async () => {
    installFetch([{ isOperator: true, approvals: [githubApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('create_issue org/repo: "Bug: widget breaks"')).toBeDefined();
    expect(screen.getByText('github_create_issue')).toBeDefined();
    expect(screen.getByText('org/repo')).toBeDefined();
    expect(screen.getByText('append')).toBeDefined();
  });

  it('offers No / Yes / 5m / 24h instead of the default two-button row', async () => {
    installFetch([{ isOperator: true, approvals: [githubApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByRole('button', { name: 'No' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Yes' })).toBeDefined();
    expect(screen.getByRole('button', { name: '5m' })).toBeDefined();
    expect(screen.getByRole('button', { name: '24h' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('posts decision=approve with mode=single when Yes is clicked', async () => {
    const spy = installFetch(
      [{ isOperator: true, approvals: [githubApproval()] }, { isOperator: true, approvals: [githubApproval({ status: 'approved' })] }],
      { ok: true, body: { approval: githubApproval({ status: 'approved' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Yes' });

    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));

    await waitFor(() => expect(screen.getByText('Proposal approve.')).toBeDefined());
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'approve', mode: 'single' }) });
  });

  it('posts decision=approve with mode=5m when the 5m button is clicked', async () => {
    const spy = installFetch(
      [{ isOperator: true, approvals: [githubApproval()] }, { isOperator: true, approvals: [githubApproval({ status: 'approved' })] }],
      { ok: true, body: { approval: githubApproval({ status: 'approved' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: '5m' });

    fireEvent.click(screen.getByRole('button', { name: '5m' }));

    await waitFor(() => expect(screen.getByText('Proposal approve.')).toBeDefined());
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'approve', mode: '5m' }) });
  });

  it('posts decision=reject (no mode) when No is clicked', async () => {
    const spy = installFetch(
      [{ isOperator: true, approvals: [githubApproval()] }, { isOperator: true, approvals: [githubApproval({ status: 'denied' })] }],
      { ok: true, body: { approval: githubApproval({ status: 'denied' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'No' });

    fireEvent.click(screen.getByRole('button', { name: 'No' }));

    await waitFor(() => expect(screen.getByText('Proposal reject.')).toBeDefined());
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'reject' }) });
  });

  it('shows a live TTL countdown for a windowed approval and offers Withdraw', async () => {
    const windowed = githubApproval({
      status: 'approved',
      outcome: { approvedUntil: new Date(Date.now() + 5 * 60 * 1000).toISOString(), ownerAuthorization: { signature: 'sig', senderPubkey: 'pub', payload: {} } },
    });
    installFetch([{ isOperator: true, approvals: [windowed] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText(/expires in/)).toBeDefined();
    expect(screen.getByRole('button', { name: 'Withdraw' })).toBeDefined();
  });

  it('labels a single-call approval distinctly from a windowed one', async () => {
    const single = githubApproval({
      status: 'approved',
      outcome: { approvedUntil: null, ownerAuthorization: { signature: 'sig', senderPubkey: 'pub', payload: {} } },
    });
    installFetch([{ isOperator: true, approvals: [single] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText(/single-call approval/)).toBeDefined();
    expect(screen.queryByText(/expires in/)).toBeNull();
  });

  it('shows the expired badge and no decision controls for an expired proposal', async () => {
    installFetch([{ isOperator: true, approvals: [githubApproval({ status: 'expired' })] }]);
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show history' }));

    expect(await screen.findByText('expired')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
  });

  it('posts decision=withdrawn when Withdraw is clicked on an approved github card', async () => {
    const windowed = githubApproval({
      status: 'approved',
      outcome: { approvedUntil: new Date(Date.now() + 5 * 60 * 1000).toISOString(), ownerAuthorization: {} },
    });
    const spy = installFetch(
      [{ isOperator: true, approvals: [windowed] }, { isOperator: true, approvals: [githubApproval({ status: 'expired' })] }],
      { ok: true, body: { approval: githubApproval({ status: 'expired' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Withdraw' });

    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));

    await waitFor(() => expect(screen.getByText('Proposal withdrawn.')).toBeDefined());
    const decisionCall = spy.mock.calls.find(([url]) => String(url).includes('/decision'));
    expect(decisionCall?.[1]).toMatchObject({ body: JSON.stringify({ decision: 'withdrawn' }) });
  });
});

// `apps` renderer (#2375, claim code #2411): apps.provision proposals.
// Approving runs the provisioning pipeline server-side and returns a
// one-time app-signing-key claim code via `data.claimCode` — surfaced
// alongside the app's own `/claim` page URL (#2427) so the operator can
// paste the code there instead of ssh-ing in to edit an env file.
describe('per-source renderer registry — apps', () => {
  it('shows the signed anyone audience independently of private visibility before approval', async () => {
    installFetch([{ isOperator: true, approvals: [appsApproval({
      detail: { slug: 'gbs', displayName: 'GBS', visibility: 'private', signInAudience: 'anyone' },
    })] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByText('Sign-in audience')).toBeDefined();
    expect(screen.getByText('anyone')).toBeDefined();
    expect(screen.getByText(/Independent of directory visibility/)).toBeDefined();
    expect(screen.getByRole('button', { name: 'Approve & provision' })).toBeDefined();
  });
  it('discloses default provision choices for older cards without explicit values', async () => {
    installFetch([{ isOperator: true, approvals: [appsApproval()] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByText('public')).toBeDefined();
    expect(screen.getByText('dykil.imajin.ai')).toBeDefined();
    expect(screen.getByText('Node operator (default)')).toBeDefined();
  });
  it('shows the signed visibility, site owner and approved host before the operator approves', async () => {
    const summary = "Provision app 'gbs' (GBS). Visibility: private. Site owner: did:imajin:gbs; issue dev-gbs.imajin.ai from Imajin's organization.";
    installFetch([{ isOperator: true, approvals: [appsApproval({
      summary,
      detail: { slug: 'gbs', displayName: 'GBS', visibility: 'private', siteOwnerDid: 'did:imajin:gbs', domain: 'dev-gbs.imajin.ai' },
    })] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByText(summary)).toBeDefined();
    expect(screen.getByText('Visibility')).toBeDefined();
    expect(screen.getByText('private')).toBeDefined();
    expect(screen.getByText('Domain')).toBeDefined();
    expect(screen.getByText('dev-gbs.imajin.ai')).toBeDefined();
    expect(screen.getByText('Site owner')).toBeDefined();
    expect(screen.getByText('did:imajin:gbs')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Approve & provision' })).toBeDefined();
  });
  it('shows the exact existing source repository instead of a misleading template', async () => {
    installFetch([{ isOperator: true, approvals: [appsApproval({
      detail: {
        slug: 'gbs', displayName: 'GBS', sourceRepo: 'GBScontracting/Website',
        template: 'ima-jin/imajin-app-template',
      },
    })] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByText('GBScontracting/Website')).toBeDefined();
    expect(screen.getByText('Source repository')).toBeDefined();
    expect(screen.getByText(/No repository is created/)).toBeDefined();
    expect(screen.queryByText('Template')).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve & provision' })).toBeDefined();
  });
  it.each([true, false])('renders featured=%s as directory curation, never provisioning', async (featured) => {
    installFetch([{ isOperator: true, approvals: [appsApproval({
      kind: 'apps:featured',
      summary: `${featured ? 'Feature' : 'Unfeature'} Dykil in the directory`,
      detail: { appDid: 'did:imajin:dykil-app', featured },
    })] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByRole('button', { name: 'Sign directory change' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDefined();
    expect(screen.getByText(/Does not add apps to anyone/)).toBeDefined();
    expect(screen.getByText('did:imajin:dykil-app')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve & provision' })).toBeNull();
  });
  it.each(['sync', 'generate', 'set', 'rotate', 'revoke'])('renders secret %s approval with a sign control, no provisioning/reveal', async (action) => {
    const secretCard = appsApproval({
      kind: `apps:secrets-${action}`, summary: 'Change fake-app secrets',
      detail: {
        appDid: 'did:imajin:fake-app', name: 'SESSION_SECRET',
        stagingRef: 'obvious-fake-staging-ref',
        secrets: [{ name: 'SESSION_SECRET', kind: 'operator-supplied' }],
      },
    });
    installFetch([{ isOperator: true, approvals: [secretCard] }], {
      ok: true, body: { data: { claimCode: 'obvious-fake-placeholder', bearer: 'obvious-fake-placeholder' } },
    });
    render(<OperatorApprovalsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign secret change' }));
    await screen.findByText('Proposal approve.');
    expect(screen.queryByRole('button', { name: 'Approve & provision' })).toBeNull();
    expect(screen.queryByTestId('revealed-claim-code')).toBeNull();
    expect(screen.queryByTestId('revealed-bearer')).toBeNull();
    expect(document.body.textContent).not.toContain('obvious-fake-placeholder');
    expect(document.body.textContent).not.toContain('obvious-fake-staging-ref');
    expect(screen.getAllByText(/SESSION_SECRET/).length).toBeGreaterThan(0);
  });
  it('shows a pending declares-new-secrets card with append-only scope and excluded changes', async () => {
    installFetch([{ isOperator: true, approvals: [appsApproval({
      kind: 'apps:secrets-sync', summary: "'Dykil' declares new secrets",
      detail: { appDid: 'did:imajin:dykil-app', secrets: [{ name: 'LEGACY_DATABASE_URL', kind: 'operator-supplied' }],
        notApplied: 'Removal of OLD_SECRET. Scope and event changes are not applied.' },
    })] }]);
    render(<OperatorApprovalsPanel />);
    expect(await screen.findByText("'Dykil' declares new secrets")).toBeDefined();
    expect(screen.getByText(/Append only these new manifest secrets/).textContent)
      .toContain('LEGACY_DATABASE_URL (operator-supplied)');
    expect(screen.getByText(/Not applied:/).textContent).toContain('Removal of OLD_SECRET');
    expect(screen.getByRole('button', { name: 'Sign secret change' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve & provision' })).toBeNull();
  });
  it('renders the provisioning detail and Approve & provision / Deny controls', async () => {
    installFetch([{ isOperator: true, approvals: [appsApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('Dykil')).toBeDefined();
    expect(screen.getByText('dykil')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Approve & provision' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDefined();
  });

  // #2711: apps:service-scopes shares the `apps` source but renders its own card.
  it('renders "App X requests service scopes [..]" with Approve scopes / Deny for a service-scopes proposal', async () => {
    installFetch([{ isOperator: true, approvals: [serviceScopesApproval()] }]);
    render(<OperatorApprovalsPanel />);

    expect(await screen.findByText('Tripian')).toBeDefined();
    expect(screen.getByText(/requests service scopes/).textContent).toContain('[identity:read, identity:write]');
    expect(screen.getByRole('button', { name: 'Approve scopes' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Approve & provision' })).toBeNull();
  });

  it('renders a revoke proposal as "loses service scopes" with Revoke scopes / Keep', async () => {
    installFetch([
      {
        isOperator: true,
        approvals: [
          serviceScopesApproval({
            detail: { appDid: 'did:imajin:x', appName: 'Tripian', action: 'revoke', scopes: ['identity:write'], currentlyApproved: ['identity:read', 'identity:write'] },
          }),
        ],
      },
    ]);
    render(<OperatorApprovalsPanel />);

    expect((await screen.findByText(/loses service scopes/)).textContent).toContain('[identity:write]');
    expect(screen.getByRole('button', { name: 'Revoke scopes' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Keep' })).toBeDefined();
  });

  it('shows the providesScopes / dependsOn list on the card BEFORE approval, read-only, next to the approve button (#2663)', async () => {
    installFetch([
      {
        isOperator: true,
        approvals: [
          appsApproval({
            detail: {
              slug: 'dykil',
              displayName: 'Dykil',
              template: 'ima-jin/imajin-app-template',
              manifestDeclarations: {
                providesScopes: ['dykil:read', 'dykil:write'],
                dependsOn: [{ aud: 'jin.imajin.ai', scopes: ['media:read'] }],
              },
            },
          }),
        ],
      },
    ]);
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve & provision' });

    const preview = screen.getByTestId('provision-declarations-preview');
    expect(within(preview).getByTestId('provision-declarations-provides').textContent).toBe('dykil:read, dykil:write');
    const dependency = within(preview).getByTestId('provision-declarations-dependency');
    expect(within(dependency).getByText('jin.imajin.ai')).toBeDefined();
    expect(within(dependency).getByText('media:read')).toBeDefined();
    // The card itself still has exactly the approve/deny decision — the preview adds no control.
    expect(within(preview).queryAllByRole('button')).toHaveLength(0);
  });

  it('tells the operator nothing was read when the proposal carries no manifest snapshot (#2663)', async () => {
    installFetch([{ isOperator: true, approvals: [appsApproval()] }]);
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve & provision' });

    const preview = screen.getByTestId('provision-declarations-preview');
    expect(preview.getAttribute('data-state')).toBe('unread');
    expect(preview.textContent).toMatch(/provisioning stops if it is unreadable or invalid/);
  });

  it('reveals the claim code plus a paste-at URL derived from the origin and slug (#2427)', async () => {
    installFetch(
      [{ isOperator: true, approvals: [appsApproval()] }, { isOperator: true, approvals: [appsApproval({ status: 'approved' })] }],
      {
        ok: true,
        body: {
          approval: appsApproval({ status: 'approved' }),
          data: { claimCode: 'claim_plaintext_xyz', repoUrl: 'https://github.com/ima-jin/dykil', appDid: 'did:imajin:dykil-app', secretsSet: [] },
        },
      },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve & provision' });

    fireEvent.click(screen.getByRole('button', { name: 'Approve & provision' }));

    const revealBox = await screen.findByTestId('revealed-claim-code');
    expect(within(revealBox).getByText('claim_plaintext_xyz')).toBeDefined();
    expect(within(revealBox).getByText(`${globalThis.location.origin}/dykil/claim`)).toBeDefined();
  });

  it('#2437: tells the operator the app key is never pushed to Actions secrets (vault/claim only), with no seal-skipped exception notice', async () => {
    installFetch(
      [{ isOperator: true, approvals: [appsApproval()] }, { isOperator: true, approvals: [appsApproval({ status: 'approved' })] }],
      {
        ok: true,
        body: {
          approval: appsApproval({ status: 'approved' }),
          data: { claimCode: 'claim_plaintext_xyz', repoUrl: 'https://github.com/ima-jin/dykil', appDid: 'did:imajin:dykil-app', secretsSet: [] },
        },
      },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve & provision' });

    fireEvent.click(screen.getByRole('button', { name: 'Approve & provision' }));

    const revealBox = await screen.findByTestId('revealed-claim-code');
    const note = within(revealBox).getByTestId('claim-code-key-custody-note');
    expect(note.textContent).toMatch(/never pushed to GitHub Actions secrets/);
    expect(note.textContent).toMatch(/vault/);
    expect(note.textContent).toMatch(/claim code/);
    expect(screen.queryByTestId('seal-skipped-notice')).toBeNull();
    expect(document.body.textContent).not.toMatch(/was not pushed to Actions secrets|CI secrets not sealed/);
  });

  it('copies the claim-page URL (not the code) when Copy link is clicked, independently of Copy', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    installFetch(
      [{ isOperator: true, approvals: [appsApproval()] }, { isOperator: true, approvals: [appsApproval({ status: 'approved' })] }],
      { ok: true, body: { approval: appsApproval({ status: 'approved' }), data: { claimCode: 'claim_plaintext_xyz' } } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Approve & provision' });
    fireEvent.click(screen.getByRole('button', { name: 'Approve & provision' }));
    const revealBox = await screen.findByTestId('revealed-claim-code');

    fireEvent.click(within(revealBox).getByRole('button', { name: 'Copy link' }));
    await within(revealBox).findByRole('button', { name: 'Copied!' });
    expect(writeText).toHaveBeenCalledWith(`${globalThis.location.origin}/dykil/claim`);

    fireEvent.click(within(revealBox).getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(within(revealBox).getAllByRole('button', { name: 'Copied!' })).toHaveLength(2));
    expect(writeText).toHaveBeenCalledWith('claim_plaintext_xyz');
  });

  it('never reveals a claim code for a reject decision (no data in the response)', async () => {
    installFetch(
      [{ isOperator: true, approvals: [appsApproval()] }, { isOperator: true, approvals: [appsApproval({ status: 'denied' })] }],
      { ok: true, body: { approval: appsApproval({ status: 'denied' }) } },
    );
    render(<OperatorApprovalsPanel />);
    await screen.findByRole('button', { name: 'Deny' });

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));

    await waitFor(() => expect(screen.getByText('Proposal reject.')).toBeDefined());
    expect(screen.queryByTestId('revealed-claim-code')).toBeNull();
  });
});
