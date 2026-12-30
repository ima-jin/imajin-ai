import { githubConnectionBinding } from '@/src/lib/github/connection-binding';
import { githubGrantPinError } from '@/src/lib/github/grant-pin';
import type { GrantConnectionChoice } from './grant-scope-picker';

/** Repair only the pin; never replace the audience or restore a capability. */
export default function GithubGrantPin({
  audience, connectionPins, capability, connections, disabled, onRepair,
}: Readonly<{
  audience: unknown;
  connectionPins?: Record<string, string> | null;
  capability?: string;
  connections: readonly GrantConnectionChoice[];
  disabled: boolean;
  onRepair: (pins: Record<string, string>) => void;
}>) {
  const error = githubGrantPinError(audience, connectionPins);
  if (!error) return null;
  const binding = githubConnectionBinding(audience);
  const available = binding && connections.some(choice => choice.provider === 'github' && choice.slot === binding.label);
  return (
    <div className="text-xs text-amber-400 space-y-1">
      <p role="alert">GitHub connection mismatch: {error}</p>
      {binding && (
        <button type="button" disabled={disabled || !capability || !available}
          onClick={() => onRepair({ github: binding.label })}
          className="min-h-11 px-2 py-1 border border-amber-700 rounded disabled:opacity-40">
          Use audience slot {binding.label}
        </button>
      )}
      {binding && !available && <p>Connect the audience slot under this grant&apos;s owner before repairing. No fallback is permitted.</p>}
    </div>
  );
}
