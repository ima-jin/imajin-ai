import type { Identity } from '@imajin/auth';
import type { ReactElement } from 'react';

/** Trusted identity from requireAuth (including validated actingAs), never placement data. */
export type CardViewer = Identity | null;

/** A named action is a reference, not executable agent code; dispatch requires the human session. */
export type CardFix = Readonly<{ who: string } & (
  | { href: string; action?: never }
  | { action: string; href?: never }
)>;

export interface CardRequirement {
  readonly id: string;
  readonly label: string;
  readonly met: boolean;
  readonly fix: CardFix;
}

/** Public, state-free discovery metadata. No viewer data or executable functions. */
export interface CardKindDescription {
  readonly kind: string;
  readonly label: string;
  readonly description: string;
  readonly intents: readonly string[];
  readonly objectId: string;
}

/**
 * Domain-owned projection, not a workflow or step-state store.
 * resolve must read the source of truth and enforce visibility on EVERY call.
 * requirements is a pure derivation of that snapshot; render uses only the kit.
 * The current React kit is the render boundary until the OpenUI adapter ships.
 */
export interface CardKind<State> {
  readonly description: CardKindDescription;
  resolve(id: string, viewer: CardViewer): Promise<State>;
  requirements(state: State): readonly CardRequirement[];
  render(state: State, requirements: readonly CardRequirement[]): ReactElement;
}

export interface ResolvedCard {
  readonly kind: string;
  readonly id: string;
  readonly requirements: readonly CardRequirement[];
  readonly component: ReactElement;
}
