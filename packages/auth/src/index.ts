export type { Identity, AuthResult, AuthError, IdentityType, Keypair, SignedMessage, VerificationResult } from "./types";
export { githubCorpusOwner, resolveCorpusDid } from "./corpus-owner";
export { requireAuth, authErrorResponse, agentCardUrl, validateActingAs } from "./require-auth";
export type { AuthOptions, ActingAsResult } from "./require-auth";
export { requireAdmin } from "./require-admin";
export { optionalAuth } from "./optional-auth";
export { getSession } from "./session";
export { provideSessionResolver } from "./session-resolver";
export type { SessionResolver, SessionData } from "./session-resolver";
export type { SessionOptions } from "./session";
export { requireHardDID } from "./require-hard-did";
export { requireEstablishedDID } from "./require-established-did";
export { isVerifiedTier, isEstablishedTier, isStewardTier, isOperatorTier, normalizeTier } from "./tiers";
export type { IdentityTier } from "./tiers";
export { canonicalize, sign, signSync } from "./sign";
export { verify, isValidMessageStructure } from "./verify";
export * as crypto from "./crypto";
export { hexToBytes, stringToBytes, bytesToHex, bytesToMultibase, multibaseToPubkey, hexToMultibase, multibaseToHex, generateKeypair, generatePrivateKey, getPublicKey, extractPrivateKeySeed, verifySync, isValidPublicKey, isValidPrivateKey, isValidSignature, createDID } from "./crypto";
export type { Attestation, AttestationType, NostrKeyBindingClaim } from "./types/attestation";
export { ATTESTATION_TYPES, MECHANICAL_ATTESTATION_TYPES } from "./types/attestation";
export {
  KEY_ROTATED_ATTESTATION_TYPE,
  KEY_ROTATED_CONTEXT_TYPE,
  MIN_GRACE_HOURS,
  DEFAULT_GRACE_HOURS,
  computeKeyKid,
  buildKeyRotationStatement,
  createKeyRotatedPayload,
  verifyKeyRotatedPayload,
  verifyKeyRotationChain,
  trustedPublicKeysAt,
  evaluateKeyRotationPreflight,
} from "./key-rotation";
export type {
  KeyRotatedPayload,
  KeyRotationVerification,
  KeyHistoryEntry,
  KeyRotationChainVerification,
  KeyRotationPreflightInput,
  KeyRotationPreflightResult,
} from "./key-rotation";
export {
  INTRO_FUNNEL_ATTESTATION_TYPES,
  EVIDENCE_GRADED_ATTESTATION_TYPES,
  DISCLOSURE_SCOPES,
  DEFAULT_DISCLOSURE_SCOPE,
  EVIDENCE_GRADES,
  INTRO_FUNNEL_CONTEXT_TYPE,
  INTRO_FUNNEL_DELEGATION_CAPABILITY,
  isIntroFunnelAttestationType,
  isDisclosureScope,
  evidenceGradeForAttestationStatus,
  expectedPrevEventType,
  verifyFunnelChainLink,
  verifyFunnelChain,
  funnelCorrelationContext,
  capabilityForDelegatedAttestationType,
} from "./intro-funnel";
export type {
  IntroFunnelAttestationType,
  DisclosureScope,
  EvidenceGrade,
  FunnelChainEvent,
  FunnelChainVerification,
} from "./intro-funnel";
export { verifyNostrSig, signNostrAttestation, getNostrPublicKey, nostrAttestationDigest } from "./nostr-crypto";
// #1978 — agent.turn.evidence payload / hashing / signing contract, shared
// with the agent side (the OpenClaw Imajin plugin's turn-finalization hook).
export {
  TURN_EVIDENCE_ATTESTATION_TYPE,
  TURN_EVIDENCE_CONTEXT_TYPE,
  TURN_EVIDENCE_MAX_BATCH,
  sha256Hash,
  hashToolIo,
  normalizeHash,
  buildTurnEvidencePayload,
  parseTurnEvidencePayload,
  turnEvidenceSigningFields,
  turnEvidenceSigningMessage,
} from "./turn-evidence";
export type {
  TurnEvidenceTool,
  TurnEvidencePayload,
  TurnEvidenceFields,
  TurnEvidenceParseResult,
} from "./turn-evidence";
// createDbResolver deliberately does NOT live here — it's the only thing in
// this package that references drizzle-orm, and bundling it into the root
// entry drags a static, build-time-unresolvable `drizzle-orm` import into
// every consumer that installs `@imajin/auth` without also installing
// drizzle-orm. Import it from "@imajin/auth/resolve-db" instead — see the
// comment atop src/resolve-db.ts.
export { resolvePublicKey, createHttpResolver } from "./resolve";
export type { ResolvedIdentity, PublicKeyResolver } from "./resolve";
export {
  TOKEN_TTL,
  CHALLENGE_TTL,
  NODE_REGISTRATION_TTL,
  NODE_HEARTBEAT_INTERVAL,
  NODE_STALE_THRESHOLD,
  NODE_UNREACHABLE_THRESHOLD,
  NODE_GRACE_PERIOD,
  GRANT_DEFAULT_TTL,
  GRANT_MAX_TTL,
  GRANT_INTROSPECTION_CACHE_TTL,
  KNOCK_TTL,
  KNOCK_TARGET_RATE_LIMIT,
  KNOCK_TARGET_RATE_WINDOW,
  KNOCK_IP_RATE_LIMIT,
  KNOCK_IP_RATE_WINDOW,
  DID_WEB_RESOLUTION_TIMEOUT_MS,
  EVENT_SUBSCRIPTION_RETENTION,
  EVENT_SUBSCRIPTION_CATCHUP_PAGE_SIZE,
  // #2082: the same signed-message clock-skew bounds `verify.ts` already
  // enforces, reused (not reinvented) for bounding a client-claimed
  // `decidedAt` on an operator countersignature.
  SIGNED_MESSAGE_MAX_AGE,
  FUTURE_TOLERANCE,
} from "./constants";
export type { NodeHeartbeat, NodeRegistration, NodeRegistrationRequest, NodeRegistrationResponse, NodeAttestation } from "./types/node";
export { getEmailForDid, getDidForEmail, resolveDidForEmail, resolveEmailForDid, resolveIdentitiesForDids } from "./credentials";
export type { ResolvedIdentitySummary } from "./credentials";
export {
  emitAttestation,
  getAttestationForwardFailureCount,
  _resetAttestationForwardFailureCountForTests,
} from "./emit-attestation";
export { evaluateEligibility } from "./evaluate-eligibility";
export type { EligibilityEvaluation } from "./evaluate-eligibility";
export { backfillContactEmail } from "./backfill-contact-email";
export type { ContactEmailBackfillResult } from "./backfill-contact-email";
export { SCOPES, validateScopes } from "./scopes";
export type { Scope } from "./scopes";
export {
  validateProvidedScopes,
  resolveAppScopes,
  validateDependsOn,
  tokenAudiences,
  ownNamespaceScopes,
  approvedScopeCeiling,
  clampToApprovedCeiling,
  scopesForAudience,
} from "./app-scopes";
export type { AppDependency, ScopeAssignment } from "./app-scopes";
// Declarative scope vocabulary (#1253) — the single source of truth that SCOPES,
// the MCP capability ceiling, connector scope-manifest descriptors, and the
// connector-card UI list are all projections of. Client components should import
// from "@imajin/auth/scope-vocabulary" instead, to stay out of this server index.
export {
  SCOPE_VOCABULARY,
  CONNECTOR_DIDS,
  CONNECTOR_CHANNELS,
  isConnectorScope,
  deriveScopeReleaseTier,
  viewerForScope,
  uiLabelForScope,
  manifestLabelForScope,
  isCredentialFreeScope,
  isServiceEligibleScope,
  serviceEligibleScopes,
  scopeEntry,
  isKnownScope,
  scopesForConnector,
  scopesForSurface,
  allScopes,
} from "./scope-vocabulary";
export type {
  ConnectorId,
  CapabilitySurface,
  ScopeReleaseTier,
  ScopeClassification,
  ScopeVocabularyEntry,
  PlatformScopeEntry,
  ConnectorScopeEntry,
} from "./scope-vocabulary";
export {
  BROKER_RELEASE_MODES,
  BROKER_PREDICATE_NAMES,
  BROKER_TERM_VOCABULARIES,
  BROKER_FIELD_VOCABULARY,
  BROKER_PURPOSE_VOCABULARY,
  brokerFieldEntry,
  brokerPurposeEntry,
  brokerTermVocabulary,
  isKnownBrokerField,
  isKnownBrokerPurpose,
  isBrokerReleaseMode,
  isBrokerPredicateName,
  allBrokerPurposes,
  allBrokerFields,
  brokerFieldsForPurpose,
  isBrokerFieldAllowedForPurpose,
  brokerPredicatesForField,
  validateBrokerPurposeFields,
  normalizeBrokerTerm,
} from "./broker-consent-vocabulary";
export type {
  BrokerReleaseMode,
  BrokerPredicateName,
  BrokerFieldValueType,
  BrokerTermVocabularyId,
  BrokerTermEntry,
  BrokerTermVocabulary,
  BrokerFieldVocabularyEntry,
  BrokerFieldName,
  BrokerPurposeVocabularyEntry,
  BrokerPurpose,
} from "./broker-consent-vocabulary";
export { requireAppAuth } from "./require-app-auth";
export type { AppAuthContext, AppAuthResult } from "./require-app-auth";
export { verifyAppToken } from "./app-token";
export { resolveAppAudience, isAppAudienceSlug, APP_AUD_ENV } from "./app-audience";
export type { AppTokenVerification } from "./app-token";
export { requireSessionOrAppToken } from "./require-session-or-app-token";
export type {
  SessionOrTokenAuth,
  SessionOrTokenAuthResult,
  SessionOrTokenAuthOptions,
} from "./require-session-or-app-token";
export { requireHardDIDOrAppToken } from "./require-hard-did-or-app-token";
export { resolveEffectiveDid } from "./resolve-effective-did";
export type { EffectiveDidResult } from "./resolve-effective-did";
// Webhook runtime uses Node filesystem/advisory-lock APIs. Import it from
// "@imajin/auth/kernel-webhook" so unrelated browser consumers of this root
// (including money's pure cryptographic helpers) do not load child_process.
export type {
  KernelWebhookErrorCode,
  KernelWebhookKey,
  KernelWebhookPinStore,
  KernelWebhookNonceStore,
  VerifyKernelWebhookOptions,
} from "./kernel-webhook";
export { resolveActingDid, resolveComposedBy, isUnderActAs } from "./acting-did";
export {
  GRANT_SCOPE_REGISTRY,
  GRANT_SCOPE_GRAMMAR,
  isKnownGrantScope,
  grantScopeEntry,
  allGrantScopes,
  validateGrantCapabilities,
  eventTypesForGrantScopes,
  ATTEST_DELEGATION_PREFIX,
  buildAttestDelegationCapability,
  parseAttestDelegationCapability,
} from "./grant-scopes";
export type { GrantScope, AttestDelegationCapability } from "./grant-scopes";
export {
  isDid,
  isDelegationAudience,
  audienceAllows,
  isOnBehalfOfChain,
  grantProvenance,
} from "./delegation-grant";
export type {
  DelegationAudience,
  CapabilityRevocation,
  DelegationGrant,
  DelegationProvenance,
} from "./delegation-grant";
export { submitDelegatedAttestation } from "./delegated-attestation-client";
export type { DelegatedAttestationInput, DelegatedAttestationResult } from "./delegated-attestation-client";
export {
  KNOCK_SELF_DESCRIPTION_MAX_LENGTH,
  KNOCK_MAX_REQUESTED_CAPABILITIES,
  KNOCK_STATUSES,
  EXTERNAL_DID_VERIFICATION_STATES,
  isKnockPublicKey,
  isKnockRequestedCapabilities,
  isKnockSelfDescription,
  isKnockExternalDid,
} from "./knock";
export type { KnockStatus, ExternalDidVerificationState } from "./knock";
export { loadFromVault, authenticateBootstrapIdentity } from "./vault-client";
export { bootstrapInternalApiKey, provideInternalApiKey, getVaultInternalApiKey } from "./internal-post";
export { getRequiredVaultReadiness } from "./internal-post";
export { retryRequiredVaultLoad } from "./vault-load-retry";
export { VaultNotReadyError, VAULT_NOT_READY } from "./vault-not-ready";
export type {
  VaultBootstrapIdentity,
  VaultKeySpec,
  LoadFromVaultParams,
  VaultCredentials,
  GrantAckHandle,
  GrantAckOutcome,
} from "./vault-client";
