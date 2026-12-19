import { registerReactor } from './registry';
import { attestationReactor } from './reactors/attestation';
import { attestationNotifyReactor } from './reactors/attestation-notify';
import { auditLogReactor } from './reactors/audit-log';
import { dfosReactor } from './reactors/dfos';
import { emitReactor } from './reactors/emit';
import { mjnReactor } from './reactors/mjn';
import { notifyReactor } from './reactors/notify';
import { settleReactor } from './reactors/settle';
import { webhookReactor } from './reactors/webhook';
import { matchEngineReactor } from './match/engine';
import { notifyMatchDeliveryReactor } from './reactors/notify-match-delivery';
import { supplyRecorderReactor } from './reactors/supply-recorder';
import { brokerPredicateInvalidationReactor } from './reactors/broker-predicate-invalidation';
import { paymentRequestNotifyReactor } from './reactors/payment-request-notify';
import { loopProjectionReactor } from './reactors/loop-projection';
import { usageProjectionReactor } from './reactors/usage-projection';
import { instanceRuntimeReactor } from './reactors/instance-runtime';

// Auto-register built-in reactors on import
registerReactor('attestation', attestationReactor);
registerReactor('attestation-notify', attestationNotifyReactor);
registerReactor('audit-log', auditLogReactor);
registerReactor('dfos', dfosReactor);
registerReactor('emit', emitReactor);
registerReactor('mjn', mjnReactor);
registerReactor('notify', notifyReactor);
registerReactor('settle', settleReactor);
registerReactor('webhook', webhookReactor);
registerReactor('match-engine', matchEngineReactor);
registerReactor('notify-match-delivery', notifyMatchDeliveryReactor);
registerReactor('supply-recorder', supplyRecorderReactor);
registerReactor('broker-predicate-invalidation', brokerPredicateInvalidationReactor);
registerReactor('payment-request-notify', paymentRequestNotifyReactor);
registerReactor('loop-projection', loopProjectionReactor);
registerReactor('usage-projection', usageProjectionReactor);
registerReactor('instance-runtime', instanceRuntimeReactor);

export { publish } from './publish';
export { LoopOwnershipConflictError } from './reactors/loop-projection';
export {
  REACH_REPLY_EVENT,
  loadReachReplyEntitlements,
  matchingReachReplyEntitlements,
} from './reach-reply-subscriptions';
export type { ReachReplyEntitlement } from './reach-reply-subscriptions';
export type { PublishResult } from './publish';
export { registerChainObserver } from './chain-observer';
export type { ChainObservation, ChainObserver } from './chain-observer';
export { publishAppEvent, APP_EVENT_REACTORS, APP_EVENT_SCOPE } from './publish-app-event';
export type { AppEventInput, AppEventResult } from './publish-app-event';
export { broker } from './broker';
export { registerConsentNotificationPreparer } from './reactors/consent-request-notify';
export type { ConsentNotification, PreparedConsentNotification } from './reactors/consent-request-notify';
export { registerReactor, getReactor } from './registry';
export { registerInstanceRuntime } from './reactors/instance-runtime';
export type { InstanceRuntimeCommand, InstanceRuntimeExecutor } from './reactors/instance-runtime';
export { registerSettleExecutor, getSettleExecutor } from './reactors/settle';
export type { SettleExecutor, SettleExecutorParams, SettleExecutorResult } from './reactors/settle';
export { registerKernelWebhookSigner, getKernelWebhookSigner } from './reactors/webhook';
export type { KernelWebhookSigner, KernelWebhookRecipient } from './reactors/webhook';
export { registerEmissionExecutor, getEmissionExecutor } from './reactors/mjn';
export type { EmissionExecutor, EmissionExecutorParams, EmissionExecutorResult } from './reactors/mjn';
export { registerBrokerReactor, getBrokerReactor } from './broker-registry';
export { getChainConfig, getScopedChainConfig, getBrokerChainConfig } from './config';
export { getLotChain, recentLotsBySupplier } from './supply-lots';
export { loadEmissionConfig, parseEmissionRules, resolveAmount, resolveTarget } from './emissions';
export type { EmissionConfig, EmissionRule, EmissionTarget } from './emissions';
export { resolveConsent } from './broker-config';
export { isBrokerRelease, isBrokerRejection } from './types';
// Match engine broker reactors — registered in broker.ts alongside the core four.
export { mutualReachConsentReactor } from './reactors/mutual-reach-consent';
export { intersectionScopeReactor } from './reactors/intersection-scope';
export type {
  InstanceLifecycleData,
  InstanceLifecyclePayload,
  InstanceLifecycleType,
  BusEvent,
  FeeReceiptPayload,
  BusEventMap,
  BusEventType,
  ReactorConfig,
  ChainConfig,
  ReactorHandler,
  LoopRefs,
  LoopEventPayload,
  JsonValue,
  LoopOutput,
  LoopOutputArtifactRef,
  StoredLoopOutput,
  StripeRelaySource,
  StripePlatformRelayPayload,
  BrokerRequest,
  BrokerFieldReleaseMode,
  BrokerReleaseEnvelopeMode,
  BrokerResolvedFieldGrant,
  BrokerPredicateRequest,
  BrokerPredicateClaim,
  BrokerRelease,
  BrokerRejection,
  BrokerRejectionReason,
  BrokerResult,
  BrokerPipelineState,
  BrokerReactor,
} from './types';
export type { ConsentEntry } from './broker-config';
export type { LotChain, SupplyLotRecord, SupplyStageRecord, RecentLot } from './supply-lots';
