import type { GrantConnectionChoice } from './grant-scope-picker';

/** A provider pin is shared by all of this grant's capabilities for that provider. */
export default function GrantCapabilityConnection({
  capability, grantId, connections, connectionPins, disabled, onChange,
}: Readonly<{
  capability: string;
  grantId: string;
  connections: readonly GrantConnectionChoice[];
  connectionPins?: Record<string, string> | null;
  disabled: boolean;
  onChange: (pins: Record<string, string>) => void;
}>) {
  const provider = capability.split(':')[0];
  // Purpose rows can share a slot; they are not additional connection choices.
  const choices = [...new Map(connections.filter(choice => choice.provider === provider)
    .map(choice => [choice.slot, choice])).values()];
  const pinned = connectionPins?.[provider];
  const unavailable = pinned && !choices.some(choice => choice.slot === pinned);
  if (choices.length < 2) {
    const used = choices.find(choice => choice.slot === (pinned ?? 'primary'));
    if (unavailable) return <span>Connection: {pinned} (unavailable)</span>;
    if (used) return <span>Connection: {used.label} ({used.slot})</span>;
    if (choices.length === 1) return <span>Connection: default primary (not connected); available: {choices[0].label} ({choices[0].slot})</span>;
    return null;
  }
  return (
    <label className="block text-xs text-gray-400">
      {provider} connection
      <select
        aria-label={`Connection for ${capability} on grant ${grantId}`}
        title={`Applies to all ${provider} capabilities on this grant`}
        value={pinned ?? ''}
        disabled={disabled}
        onChange={event => onChange({ [provider]: event.target.value })}
        className="min-h-11 block max-w-full px-2 py-1 text-xs border border-gray-700 rounded bg-black text-white"
      >
        {!pinned && <option value="" disabled>Any connection (default primary)</option>}
        {unavailable && <option value={pinned} disabled>{pinned} (unavailable)</option>}
        {choices.map(choice => <option key={choice.slot} value={choice.slot}>{choice.label} ({choice.slot})</option>)}
      </select>
    </label>
  );
}
