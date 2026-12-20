// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TailscaleConnectorCard } from '../TailscaleConnectorCard';
import { ConnectorModeContext, type ConnectorMode } from '../ConnectorMode';
import { connectionInput } from '@/src/lib/tailscale/__tests__/fixtures';

const fetchMock = vi.fn();
const orgDid = 'did:imajin:org';
let sealed = false;
let pending = false;
let failure = false;
function mount(mode: ConnectorMode = { kind: 'personal' }) {
  return render(<ConnectorModeContext.Provider value={mode}><TailscaleConnectorCard /></ConnectorModeContext.Provider>);
}
function orgMode(canManage = true): ConnectorMode {
  return { kind: 'org', orgDid, canManage, members: [], statusUnavailable: false };
}
beforeEach(() => {
  sealed = false; pending = false; failure = false;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url: string, options?: RequestInit) => {
    if (options?.method === 'POST') {
      if (failure) return { ok: false, json: async () => ({ error: 'untrusted provider echo' }) };
      sealed = true;
      return { ok: true, json: async () => ({ sealed: true }) };
    }
    if (options?.method === 'DELETE') {
      sealed = false; pending = false;
      return { ok: true, json: async () => ({ revoked: true, stale: true }) };
    }
    return { ok: true, json: async () => ({
      secretSealed: sealed, credentialPending: pending, connected: sealed,
      stale: !sealed, tailnet: sealed ? 'veteze.github' : null, tags: sealed ? ['tag:jin'] : [],
      webhookPath: '/tailscale/api/webhook?principal=did%3Aimajin%3Aowner', lastSuccessAt: null,
      devices: sealed ? [{ id: 'box', hostname: 'owner-box' }] : [],
    }) };
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('write-only Tailscale connector card', () => {
  it.each(['personal', 'org'] as const)('connects and revokes in %s context without rendering credentials after sealing', async kind => {
    const mounted = mount(kind === 'personal' ? { kind: 'personal' } : orgMode());
    const button = await screen.findByRole('button', { name: 'Connect Tailscale' });
    const input = connectionInput();
    const labels = [
      ['Tailnet', input.tailnet], ['Opted-in tags (comma-separated)', 'tag:jin, tag:warp-worker'],
      ['OAuth client ID', input.clientId], ['OAuth client secret', input.clientSecret],
      ['Webhook signing secret', input.webhookSecret],
    ];
    for (const [label, value] of labels) fireEvent.change(screen.getByLabelText(label), { target: { value } });
    expect((screen.getByLabelText('OAuth client secret') as HTMLInputElement).type).toBe('password');
    const form = button.closest('form')!;
    fireEvent.submit(form);
    // The existing DOM fields are cleared before awaiting the request, even if it fails.
    expect((form.querySelector('[name=clientSecret]') as HTMLInputElement).value).toBe('');
    const revoke = await screen.findByRole('button', { name: 'Revoke Tailscale' });
    expect(screen.queryByLabelText('OAuth client secret')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('credential sealed');
    expect(screen.getByRole('status').tagName).toBe('OUTPUT');
    expect(mounted.container.textContent?.includes(input.clientSecret)).toBe(false);
    const post = fetchMock.mock.calls.find(([, options]) => options?.method === 'POST')!;
    expect(JSON.parse(post[1].body)).toMatchObject({ tags: ['tag:jin', 'tag:warp-worker'], tailnet: input.tailnet });
    for (const [, options] of fetchMock.mock.calls) {
      expect(options.headers['X-Acting-As']).toBe(kind === 'org' ? orgDid : undefined);
    }
    fireEvent.click(revoke);
    await screen.findByRole('button', { name: 'Connect Tailscale' });
    expect(screen.getByRole('status').textContent).toContain('stale');
    expect(fetchMock.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(true);
  });
  it('renders sealed status after reload without requesting or showing a secret', async () => {
    sealed = true;
    mount();
    await screen.findByRole('button', { name: 'Revoke Tailscale' });
    expect(screen.queryByLabelText('OAuth client ID')).toBeNull();
    expect(screen.queryByLabelText('Webhook signing secret')).toBeNull();
    expect(screen.getByText('owner-box')).toBeTruthy();
  });
  it('keeps revoke accessible for pending custody', async () => {
    pending = true;
    mount();
    await screen.findByRole('button', { name: 'Revoke Tailscale' });
    expect(screen.getByRole('status').textContent).toContain('Waiting for owner approval');
  });
  it('refuses denied org context without any personal fallback request', () => {
    mount(orgMode(false));
    expect(screen.getByRole('alert').textContent).toContain('organization admin');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('does not render provider errors or retain form credentials on a failed seal', async () => {
    failure = true;
    mount();
    const button = await screen.findByRole('button', { name: 'Connect Tailscale' });
    const input = connectionInput();
    for (const [name, value] of Object.entries({ ...input, tags: input.tags.join(',') })) {
      fireEvent.change(button.closest('form')!.querySelector(`[name=${name}]`)!, { target: { value } });
    }
    fireEvent.submit(button.closest('form')!);
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).not.toContain('untrusted provider echo');
    expect((screen.getByLabelText('OAuth client secret') as HTMLInputElement).value).toBe('');
  });
  it('reports status read failure instead of offering an unscoped connect', async () => {
    fetchMock.mockRejectedValueOnce(new Error('unavailable'));
    mount(orgMode());
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Connect Tailscale' })).toBeNull();
  });
});
