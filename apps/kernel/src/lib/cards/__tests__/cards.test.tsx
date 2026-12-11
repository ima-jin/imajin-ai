import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Identity } from '@imajin/auth';
import type { CardFix } from '../contract';
import { CardRegistry } from '../registry';
import { createProfileNameCard } from '../profile-name';
import { cardRegistry } from '../index';

const { findFirst } = vi.hoisted(() => ({ findFirst: vi.fn() }));
vi.mock('@/src/db', () => ({
  db: { query: { profiles: { findFirst } } },
}));

const person: Identity = { id: 'did:imajin:person', scope: 'actor', subtype: 'human', handle: 'personal-handle' };
const org: Identity = { ...person, actingAs: 'did:imajin:org' };

afterEach(() => vi.resetAllMocks());

describe('live card contract', () => {
  it.each([
    ['personal', person, person.id],
    ['organization', org, org.actingAs!],
  ])('reads and labels only the %s acting identity', async (_context, viewer, did) => {
    const readName = vi.fn().mockResolvedValue('Live name');
    const card = createProfileNameCard(readName);
    const state = await card.resolve(did, viewer);
    expect(readName).toHaveBeenCalledTimes(1);
    expect(readName).toHaveBeenCalledWith(did);
    expect(state).toEqual({ did, displayName: 'Live name' });
    expect(card.requirements(state)).toEqual([{
      id: 'display-name', label: 'Set a profile display name', met: true,
      fix: { who: did, href: '/profile/edit' },
    }]);
    const markup = renderToStaticMarkup(card.render(state, card.requirements(state)));
    expect(markup).toContain('Live name');
    expect(markup).not.toContain('personal-handle');
    expect(markup).toContain('Ready');
    expect(markup).not.toContain('Edit profile');
  });

  it.each([null, '', '   '])('derives an unmet requirement from missing name %j', async displayName => {
    const card = createProfileNameCard(vi.fn().mockResolvedValue(displayName));
    const state = await card.resolve(person.id, person);
    const requirements = card.requirements(state);
    expect(requirements[0].met).toBe(false);
    const markup = renderToStaticMarkup(card.render(state, requirements));
    expect(markup).toContain('Needs action');
    expect(markup).toContain('href="/profile/edit"');
    expect(markup).toContain('Profile name');
  });

  it('rejects anonymous viewers before reading state', async () => {
    const readName = vi.fn();
    await expect(createProfileNameCard(readName).resolve(person.id, null))
      .rejects.toThrow('must be authenticated');
    expect(readName).not.toHaveBeenCalled();
  });

  it.each([
    [person, 'did:imajin:other'],
    [org, person.id],
    [person, org.actingAs!],
  ])('rejects cross-identity reads for %j targeting %s', async (viewer, id) => {
    const readName = vi.fn();
    await expect(createProfileNameCard(readName).resolve(id, viewer))
      .rejects.toThrow('not visible');
    expect(readName).not.toHaveBeenCalled();
  });

  it('propagates source failure instead of claiming a requirement is met', async () => {
    const registry = new CardRegistry();
    registry.register(createProfileNameCard(vi.fn().mockRejectedValue(new Error('source unavailable'))));
    await expect(registry.resolve('profile-name', person.id, person)).rejects.toThrow('source unavailable');
  });

  it('never stores step progress: ready and not-ready follow each fresh source read', async () => {
    let liveName: string | null = null;
    const readName = vi.fn(async () => liveName);
    const registry = new CardRegistry();
    registry.register(createProfileNameCard(readName));
    const first = await registry.resolve('profile-name', person.id, person);
    expect(first.requirements[0].met).toBe(false);
    // A caller mutating an old result cannot become the source of truth.
    Object.assign(first.requirements[0], { met: true });
    expect((await registry.resolve('profile-name', person.id, person)).requirements[0].met).toBe(false);
    liveName = 'Fresh name';
    const ready = await registry.resolve('profile-name', person.id, person);
    expect(ready).toMatchObject({ kind: 'profile-name', id: person.id });
    expect(ready.requirements[0].met).toBe(true);
    expect(renderToStaticMarkup(ready.component)).toContain('Fresh name');
    liveName = null;
    expect((await registry.resolve('profile-name', person.id, person)).requirements[0].met).toBe(false);
    expect(readName).toHaveBeenCalledTimes(4);
  });

  it('uses only the registered source adapter and projects no extra profile fields', async () => {
    findFirst.mockResolvedValueOnce({ displayName: 'From DB' }).mockResolvedValueOnce(undefined);
    const result = await cardRegistry.resolve('profile-name', org.actingAs!, org);
    expect(result.requirements[0].met).toBe(true);
    expect(findFirst).toHaveBeenCalledTimes(1);
    const query = findFirst.mock.calls[0][0];
    expect(query.columns).toEqual({ displayName: true });
    const eq = vi.fn();
    query.where({ did: 'did-column' }, { eq });
    expect(eq).toHaveBeenCalledWith('did-column', org.actingAs);
    expect((await cardRegistry.resolve('profile-name', org.actingAs!, org)).requirements[0].met).toBe(false);
  });
});

describe('card registry', () => {
  it('lists only public metadata, without resolving viewer state', () => {
    const readName = vi.fn();
    const card = createProfileNameCard(readName);
    const registry = new CardRegistry();
    registry.register(card);
    expect(registry.describe()).toEqual([card.description]);
    expect(Object.keys(registry.describe()[0])).toEqual(['kind', 'label', 'description', 'intents', 'objectId']);
    expect(readName).not.toHaveBeenCalled();
    expect(Object.isFrozen(registry.describe()[0])).toBe(true);
    expect(Object.isFrozen(registry.describe()[0].intents)).toBe(true);
    Object.assign(card.description, { intents: ['mutated'] });
    expect(registry.describe()[0].intents).toEqual(['set up my profile name']);
  });

  it('rejects duplicate definitions rather than silently replacing the source', () => {
    const registry = new CardRegistry();
    const card = createProfileNameCard(vi.fn());
    registry.register(card);
    expect(() => registry.register(card)).toThrow('Duplicate card kind: profile-name');
  });

  it('rejects unknown kinds without invoking a source', async () => {
    const registry = new CardRegistry();
    await expect(registry.resolve('unknown', person.id, person)).rejects.toThrow('Unknown card kind: unknown');
  });

  it('supports link or named human-session action fixes, never both', () => {
    const link: CardFix = { who: person.id, href: '/profile/edit' };
    const action: CardFix = { who: person.id, action: 'profile.set-name' };
    // @ts-expect-error A fix must provide a link or an action.
    const missing: CardFix = { who: person.id };
    // @ts-expect-error A fix must not ambiguously provide both.
    const ambiguous: CardFix = { ...link, ...action };
    expect([link, action, missing, ambiguous]).toHaveLength(4);
  });
});
