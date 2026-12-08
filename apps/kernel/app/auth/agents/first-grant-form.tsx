import { useState } from 'react';
import { isKnownGrantScope } from '@imajin/auth/grant-scopes';
import GrantScopePicker from './grant-scope-picker';

export default function FirstGrantForm({ agentLabel, submitting, onIssue }: Readonly<{
  agentLabel: string;
  submitting: boolean;
  onIssue: (capabilities: string[]) => void;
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
    onIssue(capabilities);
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
          disabled={submitting}
        />
        <button
          type="submit"
          disabled={submitting}
          className="text-xs px-3 py-1 bg-amber-500 hover:bg-amber-400 text-black rounded transition disabled:opacity-50 whitespace-nowrap"
        >
          {submitting ? '…' : 'Issue grant'}
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
    </form>
  );
}
