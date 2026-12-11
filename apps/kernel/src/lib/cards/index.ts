import { CardRegistry } from './registry';
import { createProfileNameCard } from './profile-name';

export type { CardKind, CardKindDescription, CardViewer, CardRequirement, CardFix, ResolvedCard } from './contract';
export { CardRegistry } from './registry';

export const cardRegistry = new CardRegistry();

// Lazy DB import: public discovery enumerates definitions, never viewer state.
cardRegistry.register(createProfileNameCard(async did => {
  const { db } = await import('@/src/db');
  const profile = await db.query.profiles.findFirst({
    columns: { displayName: true },
    where: (profiles, { eq }) => eq(profiles.did, did),
  });
  return profile?.displayName ?? null;
}));
