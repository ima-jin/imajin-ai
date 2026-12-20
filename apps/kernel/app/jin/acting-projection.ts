'use client';

import { useContext, useEffect, useState } from 'react';
import { getActingAsHeaders } from '@imajin/ui/server';
import { PersonalJinReadContext, usePersonalJinScope } from './personal-jin-scope';

/** Browser reads only; authentication and acting authority remain server-owned. */
export async function readActingProjection<T>(
  path: string, signal: AbortSignal, accepts: (value: unknown) => value is T,
): Promise<T | null> {
  const response = await fetch(path, {
    credentials: 'include', cache: 'no-store', headers: getActingAsHeaders(), signal,
  });
  signal.throwIfAborted();
  if ([401, 403].includes(response.status)) return null;
  if (!response.ok) throw new Error('Projection unavailable');
  const value: unknown = await response.json();
  if (!accepts(value)) throw new Error('Invalid projection');
  return value;
}

export function useActingProjection<T>(
  path: string, intervalMs: number, accepts: (value: unknown) => value is T,
  extraEvent?: string, timeoutMs?: number,
) {
  const personalOnly = useContext(PersonalJinReadContext);
  const { canRead } = usePersonalJinScope();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let controller: AbortController | undefined;
    let denied = false;
    const load = async (clear = false) => {
      if (personalOnly && !canRead()) { controller?.abort(); setData(null); return; }
      if (denied && !clear) return;
      if (clear) denied = false;
      controller?.abort();
      const current = new AbortController(); controller = current;
      if (clear) { setData(null); setError(false); }
      try {
        const signal = timeoutMs ? AbortSignal.any([current.signal, AbortSignal.timeout(timeoutMs)]) : current.signal;
        const body = await readActingProjection(path, signal, accepts);
        if (!current.signal.aborted) { denied = body === null; setData(body); setError(false); }
      } catch {
        if (!current.signal.aborted) { setData(null); setError(true); }
      }
    };
    const identity = () => { void load(true); };
    const refresh = () => { void load(); };
    const storage = (event: StorageEvent) => { if (event.key === null || event.key === 'imajin:acting-as') identity(); };
    void load(true);
    const timer = setInterval(refresh, intervalMs);
    globalThis.addEventListener('imajin:acting-as-changed', identity);
    globalThis.addEventListener('imajin:session-changed', identity);
    globalThis.addEventListener('storage', storage);
    globalThis.addEventListener('focus', refresh);
    if (extraEvent) globalThis.addEventListener(extraEvent, refresh);
    return () => {
      controller?.abort(); clearInterval(timer);
      globalThis.removeEventListener('imajin:acting-as-changed', identity);
      globalThis.removeEventListener('imajin:session-changed', identity);
      globalThis.removeEventListener('storage', storage);
      globalThis.removeEventListener('focus', refresh);
      if (extraEvent) globalThis.removeEventListener(extraEvent, refresh);
    };
  }, [path, intervalMs, accepts, extraEvent, timeoutMs, revision, personalOnly, canRead]);
  return { data, error, refresh: () => setRevision(value => value + 1) };
}
