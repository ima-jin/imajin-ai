/**
 * Hands `@imajin/auth` the kernel's vault-resolved `ATTESTATION_INTERNAL_API_KEY`
 * at boot (#2353 step 4).
 *
 * The kernel hosts the vault, so it resolves the value itself
 * (`getInternalSecret`) instead of going through `bootstrapInternalApiKey`
 * like the userspace services. This is the credential `requireAuth` /
 * `getSession` / `requireAppAuth` use for their act-as and app-validate calls
 * now that `packages/auth` has no `process.env` fallback.
 *
 * Awaits one bounded DB attempt, then releases boot on failure. A process-wide
 * retry keeps readiness red until recovery; vault update events refresh the
 * handoff too. Calls fail closed while the initial credential is unloaded.
 */
import { provideInternalApiKey, retryRequiredVaultLoad } from '@imajin/auth';
import { getInternalSecret, internalSecretField } from '../vault/internal-secret';
import { subscribeToSecret } from '../vault/subscribe';
import { ATTESTATION_INTERNAL_API_KEY_PURPOSE } from './require-internal-api-key';

const SUBSCRIBED = Symbol.for('imajin.kernel.internal-api-key-subscribed');
const state = globalThis as { [SUBSCRIBED]?: boolean };

export async function provideVaultInternalApiKey(): Promise<void> {
  if (!state[SUBSCRIBED]) {
    state[SUBSCRIBED] = true;
    subscribeToSecret(internalSecretField(ATTESTATION_INTERNAL_API_KEY_PURPOSE), () => provideVaultInternalApiKey());
  }
  return retryRequiredVaultLoad('kernel.attestation-key', async () => {
    provideInternalApiKey(await getInternalSecret(ATTESTATION_INTERNAL_API_KEY_PURPOSE));
  });
}
