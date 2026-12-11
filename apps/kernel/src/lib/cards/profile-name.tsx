import { resolveActingDid } from '@imajin/auth';
import { SummaryCard } from '@imajin/ui';
import type { CardKind } from './contract';

export interface ProfileNameState {
  readonly did: string;
  readonly displayName: string | null;
}

/** Narrow source adapter keeps the reference card independent of DB schema details. */
export type ReadProfileName = (did: string) => Promise<string | null>;

/** Tiny reference kind, not the provisioning consumer in #3477. */
export function createProfileNameCard(readName: ReadProfileName): CardKind<ProfileNameState> {
  return {
    description: {
      kind: 'profile-name',
      label: 'Profile name',
      description: 'Check whether the acting identity has a profile display name.',
      intents: ['set up my profile name'],
      objectId: 'The authenticated acting identity DID; other identities are forbidden.',
    },
    async resolve(id, viewer) {
      if (!viewer) throw new Error('Card viewer must be authenticated');
      const did = resolveActingDid(viewer);
      if (id !== did) throw new Error('Card is not visible to this viewer');
      return { did, displayName: await readName(did) };
    },
    requirements(state) {
      return [{
        id: 'display-name',
        label: 'Set a profile display name',
        met: Boolean(state.displayName?.trim()),
        fix: { who: state.did, href: '/profile/edit' },
      }];
    },
    render(state, requirements) {
      return (
        <SummaryCard title={state.displayName?.trim() || 'Profile name'}
          needsAction={requirements.some(requirement => !requirement.met)}>
          <ul>
            {requirements.map(requirement => (
              <li key={requirement.id}>
                {requirement.label}: {requirement.met ? 'Ready' : 'Needs action'}
                {!requirement.met && <a href={requirement.fix.href}>Edit profile</a>}
              </li>
            ))}
          </ul>
        </SummaryCard>
      );
    },
  };
}
