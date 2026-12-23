import { useBlocker } from 'react-router';
import { Button } from '~/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import { useMessages } from '~/i18n';
import { isAuthPath, useUnsaved } from './unsaved.ts';

/**
 * Asks before the page is left with unsaved work: another tab of the case, the list, the sidebar, a
 * document, or the browser; signing out asks by itself (unsaved.ts). A forced redirect to sign in
 * (the session ended) is never held back.
 */
export function LeaveGuard({ kind, dirty }: { kind: 'content' | 'decisions'; dirty: boolean }) {
  const t = useMessages().app.unsaved;
  useUnsaved(kind, dirty);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname && !isAuthPath(nextLocation.pathname));
  return (
    <Dialog open={blocker.state === 'blocked'} onOpenChange={(open) => !open && blocker.reset?.()}>
      <DialogContent>
        <DialogTitle>{t.title}</DialogTitle>
        <DialogDescription>{t.leaveText}</DialogDescription>
        <DialogFooter>
          <Button variant="outline" onClick={() => blocker.reset?.()}>
            {t.stay}
          </Button>
          <Button variant="destructive" onClick={() => blocker.proceed?.()}>
            {t.leave}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
