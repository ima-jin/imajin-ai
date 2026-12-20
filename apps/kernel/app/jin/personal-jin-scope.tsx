'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { getActingAsHeaders } from '@imajin/ui/server';

interface JinIdentity { sessionDid: string | null; actingDid: string | null; nodeDid?: string }
const JinIdentityContext = createContext<JinIdentity>({ sessionDid: null, actingDid: null });
export const PersonalJinReadContext = createContext(false);

export function JinIdentityProvider({ children, sessionDid, actingDid, nodeDid }: Readonly<JinIdentity & { children: ReactNode }>) {
  const selected = useObservedActingDid(sessionDid, actingDid);
  const identity = useMemo(() => ({ sessionDid, actingDid: selected, nodeDid }), [sessionDid, selected, nodeDid]);
  return <JinIdentityContext.Provider value={identity}>{children}</JinIdentityContext.Provider>;
}

/** Include cookie-only selectors: a fresh tab need not have a localStorage mirror. */
function browserActingDid(): string | null {
  if (typeof document === 'undefined') return null;
  const cookie = (name: string) => document.cookie.split('; ')
    .find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
  return cookie('x-acting-for') || getActingAsHeaders()['X-Acting-As'] || cookie('x-acting-as') || null;
}

function useObservedActingDid(sessionDid: string | null, initialActingDid: string | null) {
  const [actingDid, setActingDid] = useState(() => browserActingDid() ?? initialActingDid);
  useEffect(() => {
    const changed = () => setActingDid(browserActingDid() ?? sessionDid);
    const storage = (event: StorageEvent) => {
      if (event.key === null || event.key === 'imajin:acting-as') changed();
    };
    globalThis.addEventListener('imajin:acting-as-changed', changed);
    globalThis.addEventListener('imajin:session-changed', changed);
    globalThis.addEventListener('storage', storage);
    return () => {
      globalThis.removeEventListener('imajin:acting-as-changed', changed);
      globalThis.removeEventListener('imajin:session-changed', changed);
      globalThis.removeEventListener('storage', storage);
    };
  }, [sessionDid]);
  return actingDid;
}

export function usePersonalJinScope() {
  const identity = useContext(JinIdentityContext);
  const actingDid = useObservedActingDid(identity.sessionDid, identity.actingDid);
  const current = useRef({ actingDid, sessionDid: identity.sessionDid });
  current.current = { actingDid, sessionDid: identity.sessionDid };
  const canRead = useCallback(() => {
    const selected = browserActingDid() ?? current.current.actingDid;
    return !selected || selected === current.current.sessionDid;
  }, []);
  return {
    actingDid,
    personal: !actingDid || actingDid === identity.sessionDid,
    node: !!identity.nodeDid && actingDid === identity.nodeDid,
    // Recheck synchronously before a request: sibling event handlers may run before unmount.
    canRead,
  };
}

export function PersonalJinScope({ children, notice = false, allowNode = false }: Readonly<{
  children: ReactNode; notice?: boolean; allowNode?: boolean;
}>) {
  const { personal, node, actingDid } = usePersonalJinScope();
  if (personal || (allowNode && node)) return <PersonalJinReadContext.Provider value={personal}>{children}</PersonalJinReadContext.Provider>;
  if (!notice) return null;
  return <section aria-label="Personal Jin paused" className="rounded border border-amber-700 bg-amber-950/40 p-4 text-sm text-amber-200">
    <h2 className="font-semibold">Personal Jin paused</h2>
    <p>You&apos;re acting as {actingDid}. Switch to yourself to see your Jin.</p>
    <p>Personal agent cards, agent keys and owner-box cards are paused. Node-admin vault cards require the node identity.
      Use the identity switcher or Drop act-as above to switch back.</p>
  </section>;
}
