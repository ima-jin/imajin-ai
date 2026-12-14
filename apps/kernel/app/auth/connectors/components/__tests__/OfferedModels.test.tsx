// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getConnector } from '@/src/lib/kernel/connector-registry';
import { ConnectorDetail } from '../ConnectorDetail';
import type { ConnectorMode } from '../ConnectorMode';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const orgDid = 'did:imajin:org';
function transport(canEdit = true, failSave = false) {
  let offered = ['alias'];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    if (input.endsWith('/models')) {
      if (init?.method === 'PUT') {
        if (failSave) return Response.json({ error: 'Denied' }, { status: 403 });
        offered = JSON.parse(String(init.body)).offeredModelIds;
        return Response.json({ offeredModelIds: offered });
      }
      return Response.json({
        models: [{ id: 'alias', name: 'Current alias' }, { id: 'snapshot', name: 'Dated snapshot' }],
        currentModelId: 'alias', offeredModelIds: offered, canEditOfferedModels: canEdit,
      });
    }
    if (input.endsWith('/grants')) return Response.json({ grants: [] });
    return Response.json({ keySealed: true, activeScopes: [], validScopes: [], manifestAssetId: null });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const org = (canManage: boolean): ConnectorMode => ({
  kind: 'org', orgDid, canManage, members: [], statusUnavailable: false,
  initial: { provider: 'anthropic', status: 'loaded', loadedAt: '2026-12-14T00:00:00Z' },
});

describe('owner-only Offered models card section', () => {
  it.each([false, true])('renders, persists check/uncheck and reloads for acting-org=%s', async actingOrg => {
    const fetch = transport();
    const mode: ConnectorMode = actingOrg ? org(true) : { kind: 'personal' };
    const view = render(<ConnectorDetail entry={getConnector('anthropic')!} mode={mode} />);
    const current = await screen.findByRole('checkbox', { name: 'Current alias' });
    expect(current).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', { name: 'Dated snapshot' })).toHaveProperty('checked', false);
    fireEvent.click(current);
    await waitFor(() => expect(current).toHaveProperty('checked', false));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Dated snapshot' }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Dated snapshot' })).toHaveProperty('checked', true));
    view.unmount();
    render(<ConnectorDetail entry={getConnector('anthropic')!} mode={mode} />);
    expect(await screen.findByRole('checkbox', { name: 'Dated snapshot' })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', { name: 'Current alias' })).toHaveProperty('checked', false);
    const writes = fetch.mock.calls.filter(([url, init]) => url.endsWith('/models') && init?.method === 'PUT');
    expect(writes).toHaveLength(2);
    expect(writes[1][1]?.body).toBe('{"offeredModelIds":["snapshot"]}');
    if (actingOrg) {
      expect(writes[1][0]).toBe('/connections/api/org-held/anthropic/models');
      expect(writes[1][1]?.headers).toMatchObject({ 'X-Acting-As': orgDid });
    }
  });
  it('never renders the checklist without server-confirmed ownership', async () => {
    transport(false);
    render(<ConnectorDetail entry={getConnector('anthropic')!} />);
    await screen.findByRole('combobox', { name: 'Default model' });
    expect(screen.queryByText('Offered models')).toBeNull();
  });
  it('never renders for an org member, even if a transport would claim owner permission', async () => {
    const fetch = transport(true);
    render(<ConnectorDetail entry={getConnector('anthropic')!} mode={org(false)} />);
    await screen.findByRole('combobox', { name: 'Default model' });
    expect(screen.queryByText('Offered models')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('keeps the persisted selection and reports save failure', async () => {
    transport(true, true);
    render(<ConnectorDetail entry={getConnector('anthropic')!} />);
    const current = await screen.findByRole('checkbox', { name: 'Current alias' });
    fireEvent.click(current);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Could not save offered models. Try again.');
    expect(current).toHaveProperty('checked', true);
  });
});
