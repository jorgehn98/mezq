import type { SessionResponse } from '@mezq/contracts/auth';
import { useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Button } from '~/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '~/components/ui/dialog';
import { fill, useMessages } from '~/i18n';
import { api } from './api.ts';
import { countdown, idleWarning, SESSION_KEY, useSignOut } from './session.ts';

/** How old the polled deadline may be before the warning trusts it: other requests may have extended it. */
const FRESH_MS = 5_000;

/**
 * Warns before the session ends for inactivity (15 min, IDN-D4) and offers to stay: that request
 * is the only one here that counts as activity. The deadline comes from the polled session; when
 * it runs out, the next poll gets 401 and the shell takes the user to the login.
 */
export function InactivityWarning({ session }: { session: UseQueryResult<SessionResponse | null> }) {
  const m = useMessages().app.idle;
  const queryClient = useQueryClient();
  const signOut = useSignOut();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const left = idleWarning(session.data, now);
  const due = left !== undefined;
  const stale = now - session.dataUpdatedAt > FRESH_MS;
  const { refetch, isFetching } = session;
  // Before warning, and when time is up, read the deadline again (as a poll).
  useEffect(() => {
    if (due && stale && !isFetching) void refetch();
  }, [due, stale, isFetching, refetch]);

  const stay = useMutation({
    mutationFn: () => api<SessionResponse>('/api/auth/session'),
    onSuccess: (fresh) => queryClient.setQueryData(SESSION_KEY, fresh),
  });

  const open = due && !stale;
  const stayButton = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && stay.mutate()}>
      {/* Focus starts on staying: a stray Enter must not sign the user out. */}
      <DialogContent initialFocus={stayButton}>
        <DialogTitle>{m.title}</DialogTitle>
        <DialogDescription>{fill(m.text, { time: countdown(left ?? 0) })}</DialogDescription>
        <DialogFooter>
          <Button variant="outline" onClick={() => signOut.mutate()}>
            {m.signOut}
          </Button>
          <Button ref={stayButton} onClick={() => stay.mutate()} disabled={stay.isPending}>
            {m.stay}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
