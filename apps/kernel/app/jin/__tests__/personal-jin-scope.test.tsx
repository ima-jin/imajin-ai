// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { JinIdentityProvider, PersonalJinScope } from '../personal-jin-scope';
import { useActingProjection } from '../acting-projection';

function accepts(value: unknown): value is { ready: boolean } {
  return typeof (value as { ready?: unknown })?.ready === 'boolean';
}
function PersonalPanel() {
  const { data } = useActingProjection('/personal', 5000, accepts);
  return <p>{data ? 'Personal panel loaded' : 'Loading personal panel'}</p>;
}
function ConsoleScope({ actingDid = 'did:imajin:human' }: Readonly<{ actingDid?: string }>) {
  return <JinIdentityProvider sessionDid="did:imajin:human" actingDid={actingDid}>
    <PersonalJinScope notice><PersonalPanel /></PersonalJinScope>
  </JinIdentityProvider>;
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  for (const name of ['x-acting-as', 'x-acting-for']) document.cookie = `${name}=; path=/; max-age=0`;
  vi.unstubAllGlobals();
});

it('preserves the node vault lane without enabling personal agent reads for the node or another org', async () => {
  const fetchMock = vi.fn(async () => Response.json({ ready: true }));
  vi.stubGlobal('fetch', fetchMock);
  localStorage.setItem('imajin:acting-as', 'did:imajin:node');
  render(<JinIdentityProvider sessionDid="did:imajin:human" actingDid="did:imajin:node" nodeDid="did:imajin:node">
    <PersonalJinScope notice><p>Private personal agents</p></PersonalJinScope>
    <PersonalJinScope allowNode><PersonalPanel /></PersonalJinScope>
  </JinIdentityProvider>);
  await screen.findByText('Personal panel loaded');
  expect(screen.queryByText('Private personal agents')).toBeNull();
  localStorage.setItem('imajin:acting-as', 'did:imajin:another-org');
  fireEvent(globalThis, new Event('imajin:acting-as-changed'));
  expect(screen.queryByText('Personal panel loaded')).toBeNull();
});

it('allows an explicit self selector, not just an absent selector', async () => {
  localStorage.setItem('imajin:acting-as', 'did:imajin:human');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ready: true })));
  render(<ConsoleScope />);
  await screen.findByText('Personal panel loaded');
  expect(screen.queryByRole('region', { name: 'Personal Jin paused' })).toBeNull();
});

it('resumes reads after dropping a server-seeded org selector without reloading the layout', async () => {
  const fetchMock = vi.fn(async () => Response.json({ ready: true }));
  vi.stubGlobal('fetch', fetchMock);
  render(<ConsoleScope actingDid="did:imajin:artifact" />);
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent(globalThis, new Event('imajin:acting-as-changed'));
  await screen.findByText('Personal panel loaded');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('does not let a personal localStorage mirror override an acting-for org cookie', () => {
  localStorage.setItem('imajin:acting-as', 'did:imajin:human');
  document.cookie = 'x-acting-for=did:imajin:artifact; path=/';
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  render(<ConsoleScope />);
  expect(screen.getByRole('region', { name: 'Personal Jin paused' }).textContent).toContain('did:imajin:artifact');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('ignores unrelated storage events and handles a cleared identity store', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ready: true })));
  render(<ConsoleScope />);
  await screen.findByText('Personal panel loaded');
  localStorage.setItem('imajin:acting-as', 'did:imajin:artifact');
  fireEvent(globalThis, new StorageEvent('storage', { key: 'unrelated' }));
  expect(screen.queryByRole('region', { name: 'Personal Jin paused' })).toBeNull();
  fireEvent(globalThis, new StorageEvent('storage', { key: null }));
  expect(screen.getByRole('region', { name: 'Personal Jin paused' })).toBeDefined();
  localStorage.clear();
  await act(async () => { fireEvent(globalThis, new StorageEvent('storage', { key: null })); });
  await screen.findByText('Personal panel loaded');
});
