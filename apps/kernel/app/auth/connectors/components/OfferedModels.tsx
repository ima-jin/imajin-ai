'use client';

import { useState } from 'react';
import { sectionHeaders } from './ConnectorMode';

export function OfferedModels({ models, offered, route, orgDid, onSaved }: Readonly<{
  models: readonly { id: string; name: string }[];
  offered: readonly string[];
  route: string;
  orgDid: string | null;
  onSaved: (ids: string[]) => void;
}>) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(id: string, checked: boolean) {
    const ids = checked ? [...offered, id] : offered.filter(value => value !== id);
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(route, {
        method: 'PUT', headers: sectionHeaders(orgDid), body: JSON.stringify({ offeredModelIds: ids }),
      });
      if (!response.ok) throw new Error('Could not save offered models. Try again.');
      const data = await response.json() as { offeredModelIds: string[] };
      onSaved(data.offeredModelIds);
    } catch {
      setError('Could not save offered models. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return <fieldset disabled={saving} className="mt-4 space-y-2">
    <legend className="text-sm text-gray-300">Offered models</legend>
    <p className="text-xs text-gray-500">Choose models shown to your Jins. The default model is always included.</p>
    {models.map(model => <label key={model.id} className="flex items-center gap-2 text-sm text-gray-300">
      <input type="checkbox" checked={offered.includes(model.id)}
        onChange={event => { void toggle(model.id, event.target.checked); }} />
      {model.name}
    </label>)}
    {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
  </fieldset>;
}
