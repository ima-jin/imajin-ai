// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RegisteredAppsPanel } from '../registered-apps-panel';
import { AppSecretsPanel } from '../app-secrets-panel';
import { RestoreApp } from '../restore-app';
import { APPROVALS_REFRESH_EVENT } from '../approval-anchor';
import type { RegisteredApp } from '@/src/lib/apps/registered-apps';

const app: RegisteredApp = {
  id: 'app/slash', appDid: 'did:imajin:fixture-app', name: 'Fixture app', status: 'revoked',
  kind: 'delegated app', created: { at: null, by: null }, firstConsent: { at: null, by: null },
  consentingPrincipals: 0, liveConsents: 0, lastSeen: null, ended: { at: null, by: null }, revocationId: 'att_revoke',
};
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function setup(confirmed = true) {
  const fetch = vi.fn().mockResolvedValue(Response.json({ status: 'pending', proposalId: 'reinstate_fixture' }));
  const unauthorized = vi.fn();
  const confirm = vi.fn().mockReturnValue(confirmed);
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('confirm', confirm);
  const view = render(<RestoreApp app={app} onUnauthorized={unauthorized} />);
  return { fetch, unauthorized, confirm, ...view };
}
describe('Restore registered app', () => {
  it('shows Restore only for revoked rows, not expired or active apps', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ apps: [
      app, { ...app, id: 'active', status: 'active' }, { ...app, id: 'expired', status: 'expired' },
    ] })));
    render(<RegisteredAppsPanel />);
    const revoked = (await screen.findByText('revoked (1)')).closest('details')!;
    fireEvent.click(within(revoked).getByText('revoked (1)'));
    expect(screen.getAllByRole('button', { name: 'Restore' })).toHaveLength(1);
    expect(within(revoked).getByRole('button', { name: 'Restore' })).toBeDefined();
    const expired = screen.getByText('expired (1)').closest('details')!;
    fireEvent.click(within(expired).getByText('expired (1)'));
    expect(within(expired).queryByRole('button', { name: 'Restore' })).toBeNull();
  });
  it('cancel sends nothing and explains the countersign requirement', () => {
    const { fetch, confirm } = setup(false);
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(confirm).toHaveBeenCalledWith('Restore Fixture app? This proposes reinstating the same app identity. Nothing changes until you countersign in Operator approvals. Its history will be kept.');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('posts once with an encoded id, leaves status unchanged and links the pending proposal', async () => {
    const { fetch } = setup();
    const refresh = vi.fn();
    globalThis.addEventListener(APPROVALS_REFRESH_EVENT, refresh);
    try {
      const button = screen.getByRole('button', { name: 'Restore' });
      fireEvent.click(button); fireEvent.click(button);
      await screen.findByRole('status');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith('/api/admin/registry/apps/app%2Fslash/reinstate',
        expect.objectContaining({ method: 'POST', credentials: 'include' }));
      expect(screen.getByRole('status').textContent).toContain('nothing changes until you countersign');
      expect(screen.getByRole('link', { name: 'Operator approvals' }).getAttribute('href')).toBe('#approval-reinstate_fixture');
      expect(refresh).toHaveBeenCalledTimes(1);
      expect((button as HTMLButtonElement).disabled).toBe(true);
    } finally { globalThis.removeEventListener(APPROVALS_REFRESH_EVENT, refresh); }
  });
  it.each(['network', 'http', 'null', 'missing-id', 'empty-id', 'wrong-id'])('reports %s failure without claiming pending or active', async failure => {
    const { fetch } = setup();
    if (failure === 'network') fetch.mockRejectedValueOnce(new Error('private detail'));
    else if (failure === 'http') fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    else fetch.mockResolvedValueOnce(Response.json({
      null: null, 'missing-id': {}, 'empty-id': { proposalId: '' }, 'wrong-id': { proposalId: 1 },
    }[failure]));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await screen.findByRole('alert');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText(/private detail/)).toBeNull();
    expect((screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it.each([401, 403])('refreshes authorization on %s', async status => {
    const { fetch, unauthorized } = setup();
    fetch.mockResolvedValueOnce(new Response(null, { status }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(unauthorized).toHaveBeenCalledOnce());
    expect(screen.queryByRole('status')).toBeNull();
  });
  it.each([409, 503, 403])('shows the actual route reason on %s without interpreting markup', async status => {
    const { fetch } = setup();
    const reason = 'Revocation timestamp required <script>not markup</script>';
    fetch.mockResolvedValueOnce(Response.json({ error: reason }, { status }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect((await screen.findByRole('alert')).textContent).toBe(reason);
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.querySelector('script')).toBeNull();
  });
  it.each([null, {}, { error: 12 }, { error: '' }, { error: '  ' }])('falls back for malformed error body %j', async body => {
    const { fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json(body, { status: 409 }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Restore could not be proposed. Refresh before trying again.');
  });
  it('aborts on unmount and ignores a late response', async () => {
    const { fetch, unmount } = setup();
    let finish!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    const signal = fetch.mock.calls[0][1].signal as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
    finish(Response.json({ proposalId: 'late' }));
    await Promise.resolve();
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('the unchanged App secrets gate shows Sync only after active metadata arrives for the same claimed DID', async () => {
    let active = false;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({
      apps: [{ appDid: app.appDid, slug: 'fixture-app', name: app.name, active, claimed: true, secrets: [] }],
    })));
    const view = render(<AppSecretsPanel />);
    await screen.findByText(app.name, { exact: false });
    expect(screen.queryByRole('button', { name: 'Sync manifest secrets' })).toBeNull();
    view.unmount();
    active = true;
    render(<AppSecretsPanel />);
    expect(await screen.findByRole('button', { name: 'Sync manifest secrets' })).toBeDefined();
  });
});
