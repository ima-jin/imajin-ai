import type { CardKind, CardKindDescription, CardViewer, ResolvedCard } from './contract';

interface RegisteredCard {
  description: CardKindDescription;
  resolve(id: string, viewer: CardViewer): Promise<ResolvedCard>;
}

/** Definitions only: never caches state, requirements or resolved components. */
export class CardRegistry {
  private readonly kinds = new Map<string, RegisteredCard>();

  register<State>(card: CardKind<State>): void {
    const { kind } = card.description;
    if (this.kinds.has(kind)) throw new Error(`Duplicate card kind: ${kind}`);
    const description = Object.freeze({
      ...card.description,
      intents: Object.freeze([...card.description.intents]),
    });
    this.kinds.set(kind, {
      description,
      async resolve(id, viewer) {
        const state = await card.resolve(id, viewer);
        const requirements = card.requirements(state);
        return { kind, id, requirements, component: card.render(state, requirements) };
      },
    });
  }

  describe(): readonly CardKindDescription[] {
    return [...this.kinds.values()].map(card => card.description);
  }

  /** Placement supplies only a kind/id. State cannot be supplied or marked met. */
  async resolve(kind: string, id: string, viewer: CardViewer): Promise<ResolvedCard> {
    const card = this.kinds.get(kind);
    if (!card) throw new Error(`Unknown card kind: ${kind}`);
    return card.resolve(id, viewer);
  }
}
