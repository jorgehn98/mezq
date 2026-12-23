import { createContext, use, useEffect, useRef } from 'react';

/**
 * What leaving would lose: a case's edited content, QA decisions or a manual finding not saved, files
 * still on their way. Whoever holds it says so (useUnsaved); whatever would discard it (a navigation,
 * signing out, a command that ends editing) asks first. A plain holder, read when needed: nothing
 * re-renders on each keystroke.
 */
export type Unsaved = 'content' | 'decisions' | 'uploads';
export function unsavedChanges() {
  const held = new Set<{ kind: Unsaved; onDiscard: () => void }>();
  let over = false;
  return {
    has: (...kinds: Unsaved[]) => !over && [...held].some((one) => kinds.includes(one.kind)),
    /** Reports work of this kind, until the returned function is called. */
    hold: (kind: Unsaved, onDiscard: () => void = () => undefined) => {
      const one = { kind, onDiscard };
      held.add(one);
      return () => void held.delete(one);
    },
    /** The user confirmed that this is lost: whoever holds it drops it. */
    discard: (kind: Unsaved) => [...held].filter((one) => one.kind === kind).forEach((one) => one.onDiscard()),
    /** The session has ended on the server, after asking if anything was held: nothing holds its exit back. */
    end: () => {
      over = true;
    },
  };
}
export type UnsavedChanges = ReturnType<typeof unsavedChanges>;

/** The app shell's holder; outside it, one nobody reads. */
export const UnsavedChangesContext = createContext<UnsavedChanges>(unsavedChanges());

/** While `active`, reports it to the shell's holder and has the browser ask before the page is closed or reloaded. */
export function useUnsaved(kind: Unsaved, active: boolean, onDiscard?: () => void): void {
  const holder = use(UnsavedChangesContext);
  const latest = useRef(onDiscard);
  useEffect(() => {
    latest.current = onDiscard;
  });
  useEffect(() => {
    if (!active) return;
    const release = holder.hold(kind, () => latest.current?.());
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => {
      release();
      window.removeEventListener('beforeunload', warn);
    };
  }, [kind, active, holder]);
}

/** Whether a path is out of the app shell, which holds the uploads: the public site and the sign-in steps. */
const leavesShell = (pathname: string) => !/^\/app(\/|$)/.test(pathname) || /^\/app\/(login|verify|enroll|recover|invite)(\/|$)/.test(pathname);

export type Losses = { changes: boolean; uploads: boolean };
const losses = (holder: UnsavedChanges, uploads: boolean): Losses | undefined => {
  const lost = { changes: holder.has('content', 'decisions'), uploads: uploads && holder.has('uploads') };
  return lost.changes || lost.uploads ? lost : undefined;
};

/**
 * What going from one path to another would lose, Back and Forward included; undefined when nothing.
 * Uploads go on from page to page and are lost only out of the shell. An exit that is forced needs no
 * exception here: a session that ended takes the page away, and one the user ended is `end()`ed.
 */
export const lostByLeaving = (holder: UnsavedChanges, from: string, to: string): Losses | undefined => (from === to ? undefined : losses(holder, leavesShell(to)));

/**
 * Every sign-out the user asks for goes through here (the user menu, the inactivity warning, «Retry»
 * after a failed one, a change of password): with something to lose it asks first, before anything is
 * revoked.
 */
export function signOutOrAsk(holder: UnsavedChanges, ask: (lost: Losses) => void, signOut: () => void): void {
  const lost = losses(holder, true);
  if (lost) ask(lost);
  else signOut();
}
