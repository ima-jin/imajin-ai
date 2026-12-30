/**
 * Runs once when this Next.js server instance boots, before any request is
 * handled (stable since Next 15 — no `experimental.instrumentationHook`
 * flag needed).
 *
 * Registers @imajin/logger's DB-backed request/app log sink (registry.logs)
 * so that `withLogger`/`createLogger` calls throughout this app persist to
 * Postgres when `ENABLE_REQUEST_LOG` / `LOG_DB_TRANSPORT` / `ENABLE_APP_LOG`
 * are set. Core `@imajin/logger` has no `@imajin/db` dependency (#2143) —
 * this import is what opts an app that already depends on `@imajin/db` in
 * to that behavior.
 *
 * Also resolves VAULT_PATH (#2357) right here at real server boot: unlike
 * `next build` (which imports route modules, including the vault, with
 * NODE_ENV=production while collecting page data on a build machine that
 * legitimately has no VAULT_PATH set), `register()` runs only when an actual
 * server instance starts — the correct, safe place for "the kernel refuses
 * to start in production without VAULT_PATH" to actually happen, rather than
 * deferring the failure to whatever request first happens to touch the vault.
 *
 * It then LOADS the vault (#2412), logging `vault: loaded N entries from
 * <path>`. A configured VAULT_PATH whose file is missing throws here, so the
 * kernel refuses to boot instead of serving an empty vault behind a green
 * /health (unless VAULT_ALLOW_BOOTSTRAP=1 explicitly requests a first-run
 * bootstrap).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    process.env.DB_POOL_APPLICATION_NAME ??= 'kernel';
    await import('@imajin/logger/db');
    const { registerKernelSessionResolver } = await import('@/src/lib/auth/session-resolver');
    registerKernelSessionResolver();
    const { registerWsRuntime } = await import('@/src/lib/ws/register-runtime');
    registerWsRuntime();
    const { registerConsentNotifications } = await import('@/src/lib/notify/consent-notifications');
    registerConsentNotifications();

    const { loadVaultAtBoot } = await import('@/src/lib/vault/vault-repository');
    await loadVaultAtBoot();

    const { registerKernelNodeWriter } = await import('@/src/lib/registry/relay/local-node-writer');
    registerKernelNodeWriter();

    const { startTailnetPoller } = await import('@/src/lib/tailscale/poller');
    startTailnetPoller();

    // Hand @imajin/auth the vault-resolved ATTESTATION_INTERNAL_API_KEY (#2353
    // step 4) — packages/auth has no process.env fallback any more.
    const { provideVaultInternalApiKey } = await import('@/src/lib/auth/provide-vault-internal-api-key');
    await provideVaultInternalApiKey();

    // #2642: the bus `settle` reactor settles in-process through the kernel's
    // settlePayment() — no HTTP hop, no shared PAY_SERVICE_API_KEY.
    const { ensureSettleExecutorRegistered } = await import('@/src/lib/pay/settle-executor');
    ensureSettleExecutorRegistered();

    // #2735: protocol emissions are also in-process, never app/user HTTP authority.
    const { ensureEmissionExecutorRegistered } = await import('@/src/lib/pay/emission-executor');
    ensureEmissionExecutorRegistered();

    // #2798: every bus webhook uses the same published kernel key as pay callbacks.
    const { ensureWebhookSignerRegistered } = await import('@/src/lib/auth/register-webhook-signer');
    ensureWebhookSignerRegistered();

    const { ensureBusChainObserverRegistered } = await import('@/src/lib/loops/bus-chain');
    ensureBusChainObserverRegistered();
  }
}
