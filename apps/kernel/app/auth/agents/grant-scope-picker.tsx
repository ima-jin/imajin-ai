import { useState, type ComponentProps } from 'react';
import { GRANT_SCOPE_REGISTRY } from '@imajin/auth/grant-scopes';
import { scopeEntry } from '@imajin/auth/scope-vocabulary';

export interface GrantConnectionChoice {
  provider: string;
  slot: string;
  label: string;
  audienceDid?: string;
  credentialKind?: string;
}

export function readGrantConnectionPins(data: FormData): Record<string, string> | undefined {
  const entries = [...data.entries()].filter((entry): entry is [string, string] =>
    entry[0].startsWith('connectionPin:') && typeof entry[1] === 'string' && entry[1] !== '');
  return entries.length ? Object.fromEntries(entries.map(([name, value]) => [name.slice('connectionPin:'.length), value])) : undefined;
}

type GrantScopePickerProps = Omit<ComponentProps<'select'>, 'children'> & {
  excludedScopes?: ReadonlySet<string>;
  connections?: readonly GrantConnectionChoice[];
  connectionPins?: Record<string, string> | null;
};

/** Keep grant controls on the same closed registry and ordering. */
export default function GrantScopePicker({ excludedScopes, connections = [], connectionPins, ...props }: Readonly<GrantScopePickerProps>) {
  const available = GRANT_SCOPE_REGISTRY.filter(({ scope }) => !excludedScopes?.has(scope));
  const [selection, setSelection] = useState<string[]>(props.multiple ? [] : [available[0]?.scope ?? '']);
  const providers = [...new Set(selection.map(scope => scopeEntry(scope)?.connector).filter((provider): provider is NonNullable<typeof provider> => !!provider))];
  return (
    <>
    <select
      className="min-w-0 max-w-full px-2 py-1 text-xs border border-gray-700 rounded bg-black text-white focus:ring-2 focus:ring-amber-500 focus:border-transparent"
      {...props}
      onChange={(event) => {
        setSelection([...event.currentTarget.selectedOptions].map(option => option.value));
        props.onChange?.(event);
      }}
    >
      {available.map(({ scope }) => (
        <option key={scope} value={scope}>{scope}</option>
      ))}
    </select>
    {providers.map(provider => {
      const choices = [...new Map(connections.filter(connection => connection.provider === provider)
        .map(connection => [connection.slot, connection])).values()];
      const pinned = connectionPins?.[provider];
      if (!pinned && choices.length < 2) return null;
      return (
        <label key={provider} className="block text-xs text-gray-400">
          {provider} connection
          <select
            name={`connectionPin:${provider}`}
            aria-label={`${provider} connection`}
            defaultValue={pinned ?? ''}
            disabled={props.disabled || !!pinned}
            className="block max-w-full px-2 py-1 text-xs border border-gray-700 rounded bg-black text-white"
          >
            {!pinned && <option value="">Any connection (default primary)</option>}
            {pinned && !choices.some(choice => choice.slot === pinned) && <option value={pinned}>{pinned} (unavailable)</option>}
            {choices.map(choice => <option key={choice.slot} value={choice.slot}>{choice.label} ({choice.slot})</option>)}
          </select>
          {pinned && <span>Grant pinned to {pinned}; change it on an existing capability row.</span>}
        </label>
      );
    })}
    </>
  );
}
