// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ConnectionSlots } from '../ConnectionSlots';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const installation = {
  slot: 'primary', label: 'Organization', accountEmail: null, connected: true,
  accountLogin: 'artifactadsinc', installationId: '456', credentialKind: 'installation',
};

function setup(connections: Record<string, unknown>[], actingDid?: string, ownerDid = actingDid ?? 'did:human', connectorId = 'github') {
  const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async url => Response.json(
    url.startsWith('/auth/api/grants/slot-references') ? { ownerDid, grants: [] } : { ownerDid, connections },
  ));
  vi.stubGlobal('fetch', fetcher);
  render(<ConnectionSlots connectorId={connectorId} actingDid={actingDid}>{slot => <p>Controls for {slot}</p>}</ConnectionSlots>);
  return fetcher;
}

describe('slot account and provider identity', () => {
  it.each([undefined, 'did:org'])('shows a connected installation without accountEmail (acting identity: %s)', async actingDid => {
    const fetcher = setup([installation], actingDid);
    const list = await screen.findByRole('list', { name: 'Connection accounts' });
    expect(within(list).getByText('@artifactadsinc · installation 456')).toBeDefined();
    expect(within(list).getByText('Connected')).toBeDefined();
    expect(screen.queryByText('No account connected')).toBeNull();
    expect(screen.getByRole('heading', { name: 'GitHub · App installation' })).toBeDefined();
    expect(screen.getByRole('option', { name: /@artifactadsinc · installation 456/ })).toBeDefined();
    const init = fetcher.mock.calls[0][1] as RequestInit | undefined;
    expect(new Headers(init?.headers).get('X-Acting-As')).toBe(actingDid ?? null);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(fetcher.mock.calls[0][0]).toBe('/connections/api/connectors/github/connections');
    expect(fetcher.mock.calls[1][0]).toBe('/auth/api/grants/slot-references?provider=github');
    const grantInit = fetcher.mock.calls[1][1] as RequestInit | undefined;
    expect(new Headers(grantInit?.headers).get('X-Acting-As')).toBe(actingDid ?? null);
  });
  it('uses the installation fallback when its login is unknown', async () => {
    setup([{ ...installation, accountLogin: null }]);
    const list = await screen.findByRole('list', { name: 'Connection accounts' });
    expect(within(list).getByText('GitHub App installation')).toBeDefined();
    expect(screen.queryByText('No account connected')).toBeNull();
  });
  it('names an installation with a known login but legacy missing installation ID', async () => {
    setup([{ ...installation, installationId: null }]);
    const list = await screen.findByRole('list', { name: 'Connection accounts' });
    expect(within(list).getByText('@artifactadsinc · GitHub App installation')).toBeDefined();
  });
  it('shows OAuth login rather than email and changes the header with the selected provider kind', async () => {
    setup([installation, {
      slot: 'personal', label: 'Personal', accountEmail: 'not-the-label@example.test',
      accountLogin: 'operator', credentialKind: 'oauth', connected: true,
    }]);
    const list = await screen.findByRole('list', { name: 'Connection accounts' });
    fireEvent.click(within(list).getByRole('button', { name: /^PersonalConnected/ }));
    expect(screen.getByRole('heading', { name: 'GitHub · OAuth (personal)' })).toBeDefined();
    expect(within(list).getByText('@operator')).toBeDefined();
    expect(screen.getByText('@operator · personal')).toBeDefined();
    expect(screen.queryByText('not-the-label@example.test')).toBeNull();
  });
  it('labels legacy connected OAuth with unknown login as needing reconnect, not disconnected', async () => {
    setup([{ slot: 'primary', label: 'Legacy', accountEmail: 'old@example.test', connected: true }]);
    const list = await screen.findByRole('list', { name: 'Connection accounts' });
    expect(within(list).getByText('login unknown — reconnect to label')).toBeDefined();
    expect(screen.queryByText('No account connected')).toBeNull();
  });
  it('shows no account only when custody is absent, even with retained account metadata', async () => {
    setup([{ ...installation, connected: false }]);
    const list = await screen.findByRole('list', { name: 'Connection accounts' });
    expect(within(list).getByText('No account connected')).toBeDefined();
    expect(within(list).getByText('Not connected')).toBeDefined();
    expect(within(list).queryByText('@artifactadsinc · installation 456')).toBeNull();
  });
  it('does not expose another owner’s labels in an acting-as-org response', async () => {
    setup([installation], 'did:org', 'did:human');
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Connection owner mismatch.');
    expect(screen.queryByText('@artifactadsinc · installation 456')).toBeNull();
  });
  it('does not mistake another provider’s connected account without email for a disconnected slot', async () => {
    setup([{ slot: 'primary', label: 'Account', accountEmail: null, connected: true }], undefined, 'did:human', 'google');
    const list = await screen.findByRole('list', { name: 'Connection accounts' });
    expect(within(list).getByText('Account connected')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Google Workspace · OAuth' })).toBeDefined();
  });
});
