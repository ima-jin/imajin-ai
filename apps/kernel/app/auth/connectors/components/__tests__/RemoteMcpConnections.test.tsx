// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import RemoteMcpConnections, { type RemoteConnection } from '../RemoteMcpConnections';

const h = vi.hoisted(() => ({ actingDid: null as string | null, fetch: vi.fn() }));
vi.mock('@imajin/ui/server', () => ({
  getActingAs: () => h.actingDid,
  getActingAsHeaders: () => h.actingDid ? { 'X-Acting-As': h.actingDid } : {},
}));
let connection: RemoteConnection;
beforeEach(() => {
  h.actingDid = null;
  connection = {
    id: 'a'.repeat(48), url: 'https://fixture.example/mcp', agentDid: 'did:imajin:testagent',
    phase: 'review', binding: 'b'.repeat(64), scopes: ['read'], availableScopes: ['read', 'propose', 'act'],
    readScope: 'read', approvedTools: [],
    tools: [{ name: 'read_record', readOnlyHint: true }, { name: 'write_record', readOnlyHint: false }],
  };
  h.fetch.mockReset().mockImplementation(async (_url, init) => {
    if (!init.body) return Response.json({ connections: [connection] });
    const body = JSON.parse(init.body);
    if (body.action === 'discover') return Response.json({ url: connection.url, scopes: connection.availableScopes, readScope: 'read' });
    if (body.action === 'approve') connection = { ...connection, phase: 'approved', approvedTools: body.tools };
    if (body.action === 'revoke') return Response.json({ disconnected: true });
    return Response.json(connection);
  });
  vi.stubGlobal('fetch', h.fetch);
  globalThis.history.replaceState(null, '', '/auth/connectors/remote');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('remote MCP tool approval', () => {
  it('groups tools by explicit hints, defaults to reads and submits only the reviewed read tool', async () => {
    render(<RemoteMcpConnections />);
    await screen.findByText('Read tools');
    const read = screen.getByRole('group', { name: 'Read tools' });
    const write = screen.getByRole('group', { name: 'Write / unclassified tools' });
    const readBox = within(read).getByRole('checkbox') as HTMLInputElement;
    const writeBox = within(write).getByRole('checkbox') as HTMLInputElement;
    expect(readBox.checked).toBe(true);
    expect(writeBox.checked).toBe(false); expect(writeBox.disabled).toBe(true);
    expect(within(read).getByText('(readOnlyHint: true)')).toBeTruthy();
    expect(within(write).getByText('(readOnlyHint: false)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected tools' }));
    await waitFor(() => expect(h.fetch.mock.calls.some(([, init]) => init.body && JSON.parse(init.body).action === 'approve')).toBe(true));
    const request = h.fetch.mock.calls.find(([, init]) => init.body && JSON.parse(init.body).action === 'approve')!;
    expect(JSON.parse(request[1].body)).toEqual({ action: 'approve', id: connection.id, binding: connection.binding, tools: ['read_record'] });
  });
  it('starts with only read scope and makes each additional scope an explicit checkbox', async () => {
    render(<RemoteMcpConnections />);
    fireEvent.change(screen.getByLabelText('MCP server URL'), { target: { value: connection.url } });
    fireEvent.click(screen.getByRole('button', { name: 'Discover OAuth scopes' }));
    const scopes = await screen.findByRole('group', { name: 'Requested scopes' });
    const boxes = within(scopes).getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.map(box => box.checked)).toEqual([true, false, false]);
    expect(boxes[0].disabled).toBe(true);
    fireEvent.click(boxes[2]); expect(boxes[2].checked).toBe(true);
  });
  it('requires explicit tool selection even with additional OAuth scopes', async () => {
    connection.scopes = ['read', 'act'];
    render(<RemoteMcpConnections />);
    const write = await screen.findByRole('group', { name: 'Write / unclassified tools' });
    const box = within(write).getByRole('checkbox') as HTMLInputElement;
    expect(box.disabled).toBe(false); expect(box.checked).toBe(false);
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected tools' }));
    await waitFor(() => expect(h.fetch.mock.calls.some(([, init]) => init.body && JSON.parse(init.body).tools?.includes('write_record'))).toBe(true));
  });
  it.each([null, 'did:imajin:org'])('pins approval and revoke to the selected identity %s', async actingDid => {
    h.actingDid = actingDid;
    render(<RemoteMcpConnections />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke connection' }));
    await waitFor(() => expect(h.fetch.mock.calls.some(([, init]) => init.body && JSON.parse(init.body).action === 'revoke')).toBe(true));
    const request = h.fetch.mock.calls.find(([, init]) => init.body && JSON.parse(init.body).action === 'revoke')!;
    expect(request[1].headers['X-Acting-As'] ?? null).toBe(actingDid);
    expect(JSON.parse(request[1].body)).toEqual({ action: 'revoke', id: connection.id });
  });
  it('clears prior identity approvals and does not render a stale in-flight response', async () => {
    let deliver!: (value: Response) => void;
    h.fetch.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    render(<RemoteMcpConnections />);
    h.actingDid = 'did:imajin:org';
    h.fetch.mockResolvedValueOnce(Response.json({ connections: [] }));
    fireEvent(globalThis, new Event('imajin:acting-as-changed'));
    deliver(Response.json({ connections: [connection] }));
    await waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Read tools')).toBeNull();
  });
  it('shows sanitized load, discovery and approval failures', async () => {
    h.fetch.mockRejectedValueOnce(new Error('local failure'));
    render(<RemoteMcpConnections />);
    await screen.findByText('Remote connections unavailable for the selected identity.');
    h.fetch.mockRejectedValueOnce(new Error('local failure'));
    fireEvent.change(screen.getByLabelText('MCP server URL'), { target: { value: connection.url } });
    fireEvent.click(screen.getByRole('button', { name: 'Discover OAuth scopes' }));
    await screen.findByText('OAuth discovery failed. Use a public HTTPS MCP server with a read scope.');
    expect(screen.getByRole('alert').textContent).toContain('OAuth discovery failed.');
  });
});
