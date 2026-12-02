'use client';

import { useCallback } from 'react';
import { agentHandleError } from '@/src/lib/auth/agent-handle';

export default function AgentHandleField({ id, value, onChange, focusOnMount = false }: Readonly<{
  id: string;
  value: string;
  onChange: (value: string) => void;
  focusOnMount?: boolean;
}>) {
  const error = agentHandleError(value);
  const focusRef = useCallback((element: HTMLInputElement | null) => {
    if (focusOnMount) element?.focus();
  }, [focusOnMount]);
  return (
    <div>
      <label htmlFor={id} className="block text-sm text-gray-400 mb-1">Handle</label>
      <div className="flex items-center gap-2">
        <input id={id} type="text" value={value}
          onChange={event => onChange(event.target.value)}
          placeholder="travel-jin" aria-describedby={`${id}-help ${id}-error`} aria-invalid={Boolean(error)} ref={focusRef}
          className="flex-1 min-w-0 px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-amber-500 focus:border-transparent" />
      </div>
      <p id={`${id}-help`} className="text-xs text-gray-600 mt-1">
        Lowercase letters, numbers, underscores, and hyphens only. The handle must be 3-64 characters and end with -jin.
        {' '}The owner name is an editable default.
      </p>
      {error && <p id={`${id}-error`} role="alert" className="text-sm text-red-400">{error}</p>}
      {value && <p className="text-sm text-gray-400">Handle: @{value}</p>}
    </div>
  );
}
