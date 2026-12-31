// Narrow build alias for the pure claim/countersign helpers: no kernel routes or DB.
export { canonicalize } from '../../packages/auth/src/sign';
export * as crypto from '../../packages/auth/src/crypto';
