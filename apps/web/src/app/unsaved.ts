import { createContext, use, useEffect } from 'react';

/**
 * Whether the page on screen holds changes that leaving would lose (a case's draft). The page
 * reports it; whatever would discard it outside the page (signing out, a command that ends editing)
 * asks first. A plain holder, read when needed: nothing re-renders on each keystroke.
 */
export function unsavedChanges() {
  let dirty = false;
  return { get: () => dirty, set: (value: boolean) => void (dirty = value) };
}
export type UnsavedChanges = ReturnType<typeof unsavedChanges>;

/** The app shell's holder; outside it, one nobody reads. */
export const UnsavedChangesContext = createContext<UnsavedChanges>(unsavedChanges());

/** Reports the page's unsaved changes while it is mounted. */
export function useReportUnsaved(dirty: boolean): UnsavedChanges {
  const holder = use(UnsavedChangesContext);
  useEffect(() => {
    holder.set(dirty);
    return () => holder.set(false);
  }, [dirty, holder]);
  return holder;
}

/**
 * The sign-in steps a session that ends (expired, revoked, signed out) is sent to. Those redirects
 * are forced: no page's unsaved changes hold them back, so a page asks before signing out instead.
 */
export const isAuthPath = (pathname: string) => /^\/app\/(login|verify|enroll|recover|invite)(\/|$)/.test(pathname);

/**
 * Every sign-out the user asks for goes through here (the user menu, the inactivity warning, «Retry»
 * after a failed one): with unsaved changes it asks first, before anything is revoked.
 */
export function signOutOrAsk(holder: UnsavedChanges, ask: () => void, signOut: () => void): void {
  if (holder.get()) ask();
  else signOut();
}
