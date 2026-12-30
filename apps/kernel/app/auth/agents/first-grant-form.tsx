import { useState } from 'react';
import { isKnownGrantScope } from '@imajin/auth/grant-scopes';
import GrantScopePicker, { readGrantConnectionPins, type GrantConnectionChoice } from './grant-scope-picker';
import { githubGrantPinError } from '@/src/lib/github/grant-pin';

export type GrantAudience = { type: 'all' } | { type: 'dids'; values: string[] };

export default function FirstGrantForm({ agentLabel, submitting, onIssue, connections = [], grantor, disabled, submitLabel = 'Issue grant' }: Readonly<{
  agentLabel: string;
  submitting: boolean;
  onIssue: (capabilities: string[], connectionPins: Record<string, string> | undefined, audience: GrantAudience) => void;
  connections?: readonly GrantConnectionChoice[];
  grantor: { did: string; name: string | null } | null;
  disabled?: boolean;
  submitLabel?: string;
}>) {
  const [error, setError] = useState('');
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const githubSelected = capabilities.some(scope => scope.startsWith('github:'));
  const githubChoices = connections.filter(choice => choice.provider === 'github' && choice.audienceDid);
  const blocked = submitting || disabled || !grantor;

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    const data = new FormData(event.currentTarget);
    const capabilities = data.getAll('capabilities').map(String);
    if (capabilities.length === 0) {
      setError('Select at least one capability.');
      return;
    }
    if (!capabilities.every(isKnownGrantScope)) {
      setError('Select only capabilities from the scope list.');
      return;
    }
    let pins = readGrantConnectionPins(data);
    let audience: GrantAudience = { type: 'all' };
    if (capabilities.some(scope => scope.startsWith('github:'))) {
      const credential = githubChoices.find(choice => choice.audienceDid === data.get('githubAudience'));
      if (!credential?.audienceDid) {
        setError('Select an available GitHub credential. No default credential will be used.');
        return;
      }
      audience = { type: 'dids', values: [credential.audienceDid] };
      pins = { ...pins, github: credential.slot };
    }
    const pinError = githubGrantPinError(audience, pins);
    if (pinError) {
      setError(pinError);
      return;
    }
    setError('');
    onIssue(capabilities, pins, audience);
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
          disabled={blocked}
          connections={connections.filter(choice => choice.provider !== 'github')}
          onChange={event => {
            setCapabilities([...event.currentTarget.selectedOptions].map(option => option.value));
            setError('');
          }}
        />
        {githubSelected && githubChoices.length > 0 && (
          <label className="block text-xs text-gray-400">
            <span>GitHub credential audience</span>
            <select name="githubAudience" aria-label={`GitHub credential audience for ${agentLabel}`}
              required defaultValue="" disabled={blocked}
              className="block min-h-11 max-w-full px-2 py-1 border border-gray-700 rounded bg-black text-white">
              <option value="">Select a credential (required)</option>
              {githubChoices.map(choice => (
                <option key={choice.audienceDid} value={choice.audienceDid}>
                  {choice.label} ({choice.slot}) — {choice.credentialKind}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="submit"
          disabled={blocked || (githubSelected && githubChoices.length === 0)}
          className="text-xs px-3 py-1 bg-amber-500 hover:bg-amber-400 text-black rounded transition disabled:opacity-50 whitespace-nowrap"
        >
          {submitting ? '…' : submitLabel}
        </button>
      </div>
      {githubSelected && <p className="text-xs text-gray-400">
        Employee OAuth/PAT grants are the write path; organization App installation grants provide the read baseline.
        {githubChoices.length === 0 && ' No available GitHub credentials for this grantor.'}
      </p>}
      {grantor && <p className="text-xs text-amber-400 break-all">Granting as {grantor.name || grantor.did} · {grantor.did}</p>}
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
    </form>
  );
}
