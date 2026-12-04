'use client';

import { useEffect, useState } from 'react';

/** For public forms embedded in an otherwise client-rendered authentication page. */
export function usePublicFormToken(scope: 'subscribe' | 'profile-register') {
  const [token, setToken] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(`/api/form-token?scope=${scope}`, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) return;
        const body = await response.json();
        if (!controller.signal.aborted && typeof body.token === 'string') setToken(body.token);
      } catch { /* Leave submission disabled until a fresh page load succeeds. */ }
    }
    void load();
    return () => controller.abort();
  }, [scope]);
  return token;
}
