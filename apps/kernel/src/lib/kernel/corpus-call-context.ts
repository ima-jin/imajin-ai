/** Verified caller context only; never populated from corpus tool arguments. */
export interface CorpusCallContext {
  /** Authenticated signer, distinct from a human's acting-as identity. */
  actorDid?: string;
  /** Verified agent principal; its scoped delegation is checked at the owner boundary. */
  memberDid?: string;
}
