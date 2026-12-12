// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SshPublicKeys } from '../SshPublicKeys';

afterEach(cleanup);
const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMzaEqZJpbGfj48pBnK+fWLR5LkMDeNzy9AQEhV+BJAa';
const key = { publicKey, fingerprint: `SHA256:${'a'.repeat(43)}`, algorithm: 'ssh-ed25519' };
const personalDid = 'did:imajin:personal', orgDid = 'did:imajin:business';

it.each([personalDid, orgDid])('lists, adds, and removes keys for %s using the selected identity', async did => {
  const transport = vi.fn(async (_url, init) => {
    if (!init?.method) return Response.json({ keys: [] });
    return Response.json({ keys: init.method === 'POST' ? [key] : [] });
  });
  render(<SshPublicKeys did={did} personalDid={personalDid} transport={transport} />);
  await screen.findByText('No SSH public keys added.');
  fireEvent.change(screen.getByLabelText('New SSH public key'), { target: { value: publicKey } });
  fireEvent.click(screen.getByText('Add public key'));
  await screen.findByText(key.fingerprint);
  expect(transport.mock.calls[1]).toEqual([
    `/profile/api/profile/${encodeURIComponent(did)}/ssh-keys`,
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ publicKey }),
      headers: { 'Content-Type': 'application/json', ...(did === orgDid ? { 'X-Acting-As': orgDid } : {}) } }),
  ]);
  fireEvent.click(screen.getByRole('button', { name: `Remove ${key.fingerprint}` }));
  await screen.findByText('No SSH public keys added.');
  expect(transport.mock.calls[2][1]).toMatchObject({ method: 'DELETE', body: JSON.stringify({ fingerprint: key.fingerprint }) });
});

it.each(['-----BEGIN OPENSSH PRIVATE KEY-----', 'ssh-ed25519 AAAA\nssh-ed25519 AAAA', 'not a public key'])(
  'rejects unsafe input locally without sending it: %s', async input => {
    const transport = vi.fn(async () => Response.json({ keys: [] }));
    render(<SshPublicKeys did={personalDid} personalDid={personalDid} transport={transport} />);
    await screen.findByText('No SSH public keys added.');
    fireEvent.change(screen.getByLabelText('New SSH public key'), { target: { value: input } });
    fireEvent.click(screen.getByText('Add public key'));
    expect(screen.getByRole('alert').textContent).toContain('never a private key');
    expect((screen.getByLabelText('New SSH public key') as HTMLTextAreaElement).value).toBe('');
    expect(transport).toHaveBeenCalledTimes(1);
  });

it('shows server validation refusal and retains existing keys on an unsuccessful remove', async () => {
  const transport = vi.fn(async (_url, init) => init?.method
    ? Response.json({ error: 'SSH key update refused' }, { status: 400 }) : Response.json({ keys: [key] }));
  render(<SshPublicKeys did={personalDid} personalDid={personalDid} transport={transport} />);
  await screen.findByText(key.fingerprint);
  fireEvent.click(screen.getByRole('button', { name: `Remove ${key.fingerprint}` }));
  expect((await screen.findByRole('alert')).textContent).toContain('SSH key update refused');
  expect(screen.getByText(key.fingerprint)).toBeTruthy();
});

it.each(['denied', 'network'])('keeps mutation controls disabled after %s load failure', async failure => {
  const transport = vi.fn(async () => {
    if (failure === 'network') throw new Error('offline');
    return Response.json({}, { status: 403 });
  });
  render(<SshPublicKeys did={orgDid} personalDid={personalDid} transport={transport} />);
  await screen.findByRole('alert');
  await waitFor(() => expect((screen.getByText('Add public key') as HTMLButtonElement).disabled).toBe(true));
});

it('clears the first identity’s keys when the selected profile changes', async () => {
  const transport = vi.fn(async url => Response.json({ keys: String(url).includes(encodeURIComponent(orgDid)) ? [] : [key] }));
  const page = render(<SshPublicKeys did={personalDid} personalDid={personalDid} transport={transport} />);
  await screen.findByText(key.fingerprint);
  page.rerender(<SshPublicKeys did={orgDid} personalDid={personalDid} transport={transport} />);
  await screen.findByText('No SSH public keys added.');
  expect(screen.queryByText(key.fingerprint)).toBeNull();
});
