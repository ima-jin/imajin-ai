// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GithubPatSection } from '../GithubPatSection';

const state = vi.hoisted(() => ({ acting: null as string | null }));
vi.mock('@imajin/ui/server', () => ({ getActingAs: () => state.acting }));
afterEach(() => { cleanup(); state.acting = null; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const pat = (label = 'writer') => ({ label, audienceDid: `did:imajin:github-pat:${label}` });
const tokenValue = () => crypto.randomUUID();
async function mount(pats = [pat()], status = 200) {
  const fetch = vi.fn().mockResolvedValue(Response.json({ pats }, { status }));
  vi.stubGlobal('fetch', fetch);
  render(<GithubPatSection />);
  await act(async () => {});
  return fetch;
}
function fill(label = 'agent-two') {
  const token = screen.getByLabelText('Fine-grained token') as HTMLInputElement;
  const value = tokenValue();
  fireEvent.change(screen.getByLabelText('PAT label'), { target: { value: label } });
  fireEvent.change(token, { target: { value } });
  return { token, value, form: token.closest('form')! };
}

it.each([null, 'did:imajin:org'])('seals a masked uncontrolled token and shows only the returned audience (acting=%s)', async acting => {
  state.acting = acting;
  const fetch = await mount();
  const { token, value, form } = fill();
  expect(token.type).toBe('password');
  expect(token.getAttribute('value')).toBeNull();
  expect(token.autocomplete).toBe('off');
  let finish!: (response: Response) => void;
  fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fireEvent.submit(form);
  expect(token.value).toBe('');
  const [url, init] = fetch.mock.calls[1];
  expect(url).toBe('/github/api/pats');
  expect(init.method).toBe('POST');
  expect(JSON.parse(init.body)).toEqual({ label: 'agent-two', token: value });
  expect(init.headers['X-Acting-As']).toBe(acting ?? undefined);
  await act(async () => { finish(Response.json(pat('agent-two'), { status: 201 })); });
  expect(screen.getByRole('status').textContent).toBe('Sealed PAT audience: did:imajin:github-pat:agent-two');
  expect(token.value).toBe('');
  expect(document.body.innerHTML).not.toContain(value);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
});

it('pins removal to the verified acting org and ignores a late result after switching', async () => {
  state.acting = 'did:imajin:org';
  const fetch = await mount();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  let finish!: (response: Response) => void;
  fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove PAT writer' }));
  expect(fetch).toHaveBeenLastCalledWith('/github/api/disconnect?slot=writer&remove=true', {
    method: 'POST', headers: { 'X-Acting-As': 'did:imajin:org' },
  });
  fetch.mockResolvedValueOnce(Response.json({ pats: [pat('personal')] }));
  await act(async () => {
    state.acting = null;
    globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
  });
  await act(async () => { finish(Response.json({ connected: false })); });
  expect(screen.getByText('personal')).toBeDefined();
  expect(screen.queryByRole('status')).toBeNull();
});

it.each(['../bad', '', 'UPPER', 'x'.repeat(65)])('validates label %s before sending custody input', async label => {
  const fetch = await mount([]);
  const { form, token } = fill(label);
  fireEvent.submit(form);
  await screen.findByRole('alert');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(token.value).toBe('');
});

it.each(['network', 'denied'])('clears token and never displays a transport or route error body (%s)', async failure => {
  const fetch = await mount([]);
  const { form, token, value } = fill();
  if (failure === 'network') fetch.mockRejectedValueOnce(new Error(value));
  else fetch.mockResolvedValueOnce(Response.json({ error: value }, { status: 403 }));
  fireEvent.submit(form);
  await screen.findByRole('alert');
  expect(token.value).toBe('');
  expect(document.body.innerHTML).not.toContain(value);
  expect(screen.getByRole('button', { name: 'Seal PAT' })).toHaveProperty('disabled', false);
});

it.each(['writer', 'primary'])('removes %s through the existing disconnect path only', async label => {
  const fetch = await mount([pat(label)]);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  fetch.mockResolvedValueOnce(Response.json({ connected: false }));
  fireEvent.click(screen.getByRole('button', { name: `Remove PAT ${label}` }));
  await screen.findByText('No sealed PATs.');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('history is retained'));
  expect(fetch).toHaveBeenLastCalledWith(
    `/github/api/disconnect?slot=${label}${label === 'primary' ? '' : '&remove=true'}`,
    { method: 'POST', headers: {} },
  );
});

it('does not remove on cancelled confirmation and retains a failed removal', async () => {
  const fetch = await mount();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const button = screen.getByRole('button', { name: 'Remove PAT writer' });
  fireEvent.click(button);
  expect(fetch).toHaveBeenCalledTimes(1);
  confirm.mockReturnValue(true);
  fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  fireEvent.click(button);
  await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: 'Remove PAT writer' })).toBeDefined();
});

it.each([401, 403, 503])('hides custody controls when the owner list returns %s', async status => {
  await mount([], status);
  expect(screen.queryByLabelText('Fine-grained token')).toBeNull();
  expect(screen.queryByRole('region')).toBeNull();
});

it('hides controls on network failure or after a switch to a delegated identity', async () => {
  const fetch = await mount();
  fill();
  fetch.mockRejectedValueOnce(new TypeError('unavailable'));
  await act(async () => {
    state.acting = 'did:imajin:org';
    globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
  });
  expect(screen.queryByRole('region')).toBeNull();
  expect(fetch).toHaveBeenLastCalledWith('/github/api/pats', {
    cache: 'no-store', headers: { 'X-Acting-As': 'did:imajin:org' },
  });
});

it('ignores a late list from the previous identity', async () => {
  let finish!: (response: Response) => void;
  const fetch = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(Response.json({ pats: [] }));
  vi.stubGlobal('fetch', fetch);
  render(<GithubPatSection />);
  await act(async () => {
    state.acting = 'did:imajin:org';
    globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
  });
  await screen.findByText('No sealed PATs.');
  await act(async () => { finish(Response.json({ pats: [pat('personal')] })); });
  expect(screen.queryByText('personal')).toBeNull();
});

it('ignores a seal completed after switching owners', async () => {
  const fetch = await mount();
  const { form } = fill();
  let finish!: (response: Response) => void;
  fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fireEvent.submit(form);
  fetch.mockResolvedValueOnce(Response.json({ pats: [] }));
  await act(async () => {
    state.acting = 'did:imajin:org';
    globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
  });
  await act(async () => { finish(Response.json(pat('agent-two'), { status: 201 })); });
  await waitFor(() => expect(screen.queryByText('agent-two')).toBeNull());
  expect(screen.queryByRole('status')).toBeNull();
});
