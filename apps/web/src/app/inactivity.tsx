import type { SessionResponse } from '@mezq/contracts/auth';
import { useMutation, useQueryClient, type UseMutationResult, type UseQueryResult } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { FormMessage } from '~/components/field';
import { Button } from '~/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import { fill, useMessages } from '~/i18n';
import { api } from './api.ts';
import { countdown, idleWarning, SESSION_KEY } from './session.ts';

/** A deadline read this recently is trusted to open the warning. */
const CONFIRM_MS = 5_000;
/** While the warning is open, the deadline is read again this often (another tab may have kept the session). */
const RECHECK_MS = 15_000;

/**
 * Warns before the session ends for inactivity (15 min, IDN-D4) and offers to keep it: that request
 * is the only one here that counts as activity. The deadline comes from the polled session. The
 * warning opens once a recent read confirms it is due, and stays open, whatever the background
 * reads do, until it no longer is; when time runs out, the next read gets 401 and the shell takes
 * the user to the login.
 */
export function InactivityWarning({
  session,
  signOut,
  onSignOut,
}: {
  session: UseQueryResult<SessionResponse | null>;
  /** The sign-out's state, shown here. */
  signOut: UseMutationResult<void, Error, void>;
  /** Signs out the way every sign-out does: asking first when something is unsaved (signOutOrAsk). */
  onSignOut: () => void;
}) {
  const m = useMessages();
  const t = m.app.idle;
  const queryClient = useQueryClient();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const left = idleWarning(session.data, now);
  const due = left !== undefined;
  const lastRead = Math.max(session.dataUpdatedAt, session.errorUpdatedAt);
  const [open, setOpen] = useState(false);
  if (due && !open && now - lastRead <= CONFIRM_MS) setOpen(true);
  if (!due && open) setOpen(false);

  // Before opening, and every RECHECK_MS while open, read the deadline again (as a poll), one read at a time.
  const { refetch, isFetching } = session;
  const stale = now - lastRead > (open ? RECHECK_MS : CONFIRM_MS);
  useEffect(() => {
    if (due && stale && !isFetching) void refetch();
  }, [due, stale, isFetching, refetch]);

  const stay = useMutation({
    mutationFn: () => api<SessionResponse>('/api/auth/session'),
    onSuccess: (fresh) => queryClient.setQueryData(SESSION_KEY, fresh),
  });

  const stayButton = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && stay.mutate()}>
      {/* Focus starts on keeping the session: a stray Enter must not sign the user out. */}
      <DialogContent initialFocus={stayButton}>
        <DialogTitle>{t.title}</DialogTitle>
        <DialogDescription>{fill(t.text, { time: countdown(left ?? 0) })}</DialogDescription>
        {stay.isError && <FormMessage tone="error">{t.stayFailed}</FormMessage>}
        {signOut.isError && <FormMessage tone="error">{m.app.user.signOutFailed}</FormMessage>}
        <DialogFooter>
          <Button variant="outline" disabled={signOut.isPending} onClick={onSignOut}>
            {t.signOut}
          </Button>
          <Button ref={stayButton} onClick={() => stay.mutate()} disabled={stay.isPending}>
            {t.stay}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
