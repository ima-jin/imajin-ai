import { useState } from 'react';
import { isKnownGrantScope } from '@imajin/auth/grant-scopes';
import GrantScopePicker, { readGrantConnectionPins, type GrantConnectionChoice } from './grant-scope-picker';

export default function FirstGrantForm({ agentLabel, submitting, onIssue, connections, disabled, submitLabel = 'Issue grant' }: Readonly<{
  agentLabel: string;
  submitting: boolean;
  onIssue: (capabilities: string[], connectionPins?: Record<string, string>) => void;
  connections?: readonly GrantConnectionChoice[];
  disabled?: boolean;
  submitLabel?: string;
}>) {
  const [error, setError] = useState('');

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const capabilities = new FormData(event.currentTarget).getAll('capabilities').map(String);
    if (capabilities.length === 0) {
      setError('Select at least one capability.');
      return;
    }
    if (!capabilities.every(isKnownGrantScope)) {
      setError('Select only capabilities from the scope list.');
      return;
    }
    setError('');
    onIssue(capabilities, readGrantConnectionPins(new FormData(event.currentTarget)));
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-2">
      <p className="text-xs text-gray-400">Select one or more capabilities. Use Ctrl or Command to select multiple.</p>
      <div className="flex items-center gap-2 flex-wrap">
        <GrantScopePicker
          name="capabilities"
          aria-label={`Capabilities to grant ${agentLabel}`}
          multiple
          required
          disabled={submitting || disabled}
          connections={connections}
        />
        <button
          type="submit"
          disabled={submitting || disabled}
          className="text-xs px-3 py-1 bg-amber-500 hover:bg-amber-400 text-black rounded transition disabled:opacity-50 whitespace-nowrap"
        >
          {submitting ? '…' : submitLabel}
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
    </form>
  );
}
