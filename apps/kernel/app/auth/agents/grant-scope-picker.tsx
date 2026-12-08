import type { ComponentProps } from 'react';
import { GRANT_SCOPE_REGISTRY } from '@imajin/auth/grant-scopes';

type GrantScopePickerProps = Omit<ComponentProps<'select'>, 'children'> & {
  excludedScopes?: ReadonlySet<string>;
};

/** Keep grant controls on the same closed registry and ordering. */
export default function GrantScopePicker({ excludedScopes, ...props }: Readonly<GrantScopePickerProps>) {
  return (
    <select
      className="min-w-0 max-w-full px-2 py-1 text-xs border border-gray-700 rounded bg-black text-white focus:ring-2 focus:ring-amber-500 focus:border-transparent"
      {...props}
    >
      {GRANT_SCOPE_REGISTRY.filter(({ scope }) => !excludedScopes?.has(scope)).map(({ scope }) => (
        <option key={scope} value={scope}>{scope}</option>
      ))}
    </select>
  );
}
