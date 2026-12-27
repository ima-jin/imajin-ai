/** Reset process-wide retry state only with fake timers installed. */
export function resetVaultRetries(): void {
  Reflect.deleteProperty(globalThis, Symbol.for('@imajin/auth/required-vault-loads'));
  Reflect.deleteProperty(globalThis, Symbol.for('imajin.kernel.internal-api-key-subscribed'));
}
