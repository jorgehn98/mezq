import { use, useState } from 'react';
import { useBlocker } from 'react-router';
import { Button } from '~/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import { useMessages, type Messages } from '~/i18n';
import { lostByLeaving, UnsavedChangesContext, type Losses } from './unsaved.ts';

/** What a question about losing work says: what is lost, how to keep it and how to go on without it. */
export interface Question {
  title: string;
  text: string;
  stay: string;
  leave: string;
}

/** Asks before unsaved work is lost: Escape and a click outside keep it. */
export function AskToLose({ question, onStay, onLeave }: { question: Question | undefined; onStay: () => void; onLeave: () => void }) {
  return (
    <Dialog open={question !== undefined} onOpenChange={(open) => !open && onStay()}>
      <DialogContent>
        {question && (
          <>
            <DialogTitle>{question.title}</DialogTitle>
            <DialogDescription>{question.text}</DialogDescription>
            <DialogFooter>
              <Button variant="outline" onClick={onStay}>
                {question.stay}
              </Button>
              <Button variant="destructive" onClick={onLeave}>
                {question.leave}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The question before leaving a page or signing out, for what each would lose. */
export function leaveQuestion(m: Messages, lost: Losses, how: 'leave' | 'signOut'): Question {
  const t = m.app.unsaved;
  if (!lost.changes) return { title: t.uploadsTitle, text: t.uploadsText, stay: t.keepUploading, leave: how === 'leave' ? t.leaveUploads : t.signOutUploads };
  const text = how === 'leave' ? t.leaveText : t.signOutText;
  return { title: t.title, text: lost.uploads ? `${text} ${t.uploadsToo}` : text, stay: t.stay, leave: how === 'leave' ? t.leave : t.signOut };
}

/**
 * The shell's one guard: any navigation the user starts, Back and Forward included, asks before it
 * loses what the page holds unsaved (useUnsaved) or cuts an upload. The browser itself asks before the
 * page is closed; signing out asks by its own (layout.tsx).
 */
export function LeaveGuard() {
  const holder = use(UnsavedChangesContext);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => lostByLeaving(holder, currentLocation.pathname, nextLocation.pathname) !== undefined);
  return blocker.state === 'blocked' ? <Blocked to={blocker.location.pathname} onStay={blocker.reset} onLeave={blocker.proceed} /> : null;
}

/** Mounted when the navigation is held: what it asks about does not change if an upload ends meanwhile. */
function Blocked({ to, onStay, onLeave }: { to: string; onStay: () => void; onLeave: () => void }) {
  const m = useMessages();
  const holder = use(UnsavedChangesContext);
  const [lost] = useState(() => lostByLeaving(holder, '', to) ?? { changes: true, uploads: false });
  return <AskToLose question={leaveQuestion(m, lost, 'leave')} onStay={onStay} onLeave={onLeave} />;
}
