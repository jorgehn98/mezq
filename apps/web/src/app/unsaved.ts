import { createContext, use, useEffect } from 'react';

/**
 * What leaving would lose: a case's edited content, QA decisions not saved, files still on their way.
 * Whoever holds it reports it; whatever would discard it from outside (signing out, a command that ends
 * editing) asks first. A plain holder, read when needed: nothing re-renders on each keystroke.
 */
export type Unsaved = 'content' | 'decisions' | 'uploads';
export function unsavedChanges() {
  const held = new Set<Unsaved>();
  return {
    has: (...kinds: Unsaved[]) => kinds.some((kind) => held.has(kind)),
    set: (kind: Unsaved, value: boolean) => void (value ? held.add(kind) : held.delete(kind)),
  };
}
export type UnsavedChanges = ReturnType<typeof unsavedChanges>;

/** The app shell's holder; outside it, one nobody reads. */
export const UnsavedChangesContext = createContext<UnsavedChanges>(unsavedChanges());

/** While `active`, reports it to the shell's holder and has the browser ask before the page is closed or reloaded. */
export function useUnsaved(kind: Unsaved, active: boolean): void {
  const holder = use(UnsavedChangesContext);
  useEffect(() => {
    if (!active) return;
    holder.set(kind, true);
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => {
      holder.set(kind, false);
      window.removeEventListener('beforeunload', warn);
    };
  }, [kind, active, holder]);
}

/**
 * The sign-in steps a session that ends (expired, revoked, signed out) is sent to. Those redirects
 * are forced: no page's unsaved changes hold them back, so a page asks before signing out instead.
 */
export const isAuthPath = (pathname: string) => /^\/app\/(login|verify|enroll|recover|invite)(\/|$)/.test(pathname);

/**
 * Every sign-out the user asks for goes through here (the user menu, the inactivity warning, «Retry»
 * after a failed one): with something to lose it asks first, before anything is revoked.
 */
export function signOutOrAsk(holder: UnsavedChanges, ask: () => void, signOut: () => void): void {
  if (holder.has('content', 'decisions', 'uploads')) ask();
  else signOut();
}
