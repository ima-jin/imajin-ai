// Shared protocol implementations, not a second claim/auth/signature grammar.
export { canonicalize } from '../../packages/auth/src/sign';
export * as crypto from '../../packages/auth/src/crypto';
export { loadFromVault, authenticateBootstrapIdentity } from '../../packages/auth/src/vault-client';
export { boxClaimContent, boxRecipientContent } from '../../apps/kernel/src/lib/auth/box-claim-contract';
export { countersignedMessage } from '../../apps/kernel/src/lib/notify/operator-countersign-fields';
export { isImportedKeyField } from '../../apps/kernel/src/lib/vault/field-grammar';
