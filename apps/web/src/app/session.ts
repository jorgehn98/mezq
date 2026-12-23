import type { Locale } from '@mezq/contracts';
import type { SessionResponse } from '@mezq/contracts/auth';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { api, isApiError } from './api.ts';

export const SESSION_KEY = ['session'] as const;

/** How often the open app polls its session; polls never extend it (IDN-D4). */
export const SESSION_POLL_MS = 60_000;
/** The inactivity warning shows this long before the session ends without activity. */
export const IDLE_WARNING_MS = 2 * 60_000;
/** And the notice of the end nothing extends, this long before it: time to finish and save. */
export const END_NOTICE_MS = 10 * 60_000;

/** The session as the app holds it: an active one with when it ends, on this browser's clock. */
export type Session = Exclude<SessionResponse, { state: 'active' }> | (Extract<SessionResponse, { state: 'active' }> & { idleEndsAt: number; endsAt: number });

/**
 * The server says how long is left, never when: whatever this clock reads, the deadlines counted
 * from the arrival of the answer (`at`) are right on it.
 */
export function heldSession(answer: SessionResponse, at: number): Session {
  return answer.state === 'active' ? { ...answer, idleEndsAt: at + answer.idleLeftMs, endsAt: at + answer.leftMs } : answer;
}

/** Reads the session. A poll is not activity; without it, the request keeps the session alive (IDN-D4). */
export const readSession = async (poll: boolean): Promise<Session> => heldSession(await api<SessionResponse>('/api/auth/session', { poll }), Date.now());

/**
 * The current session, or null without one (401). Fetched as a poll: reading the session is not
 * activity, so the countdown never keeps itself alive. Any other failure is an error, not a
 * missing session.
 */
export function useSession(poll = false) {
  return useQuery({
    queryKey: SESSION_KEY,
    queryFn: async () => {
      try {
        return await readSession(true);
      } catch (error) {
        if (isApiError(error, 401)) return null;
        throw error;
      }
    },
    staleTime: 0,
    refetchInterval: poll ? SESSION_POLL_MS : false,
    refetchOnWindowFocus: poll,
  });
}

/*
 * Tabs share the session cookie: a sign-in or sign-out in one changes whose session the others
 * hold. The tab that changed it says so through storage, and the others read their session again.
 */
export const SIGNAL_KEY = 'mezq.session';

export function announceSessionChange(): void {
  try {
    localStorage.setItem(SIGNAL_KEY, String(Date.now()));
  } catch {
    // Without storage the others notice at their next poll or focus.
  }
}

export function useSessionChanges(): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === SIGNAL_KEY) void queryClient.invalidateQueries({ queryKey: SESSION_KEY });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [queryClient]);
}

/**
 * Ends the session on the server. Only once the server confirms does the app leave for the login
 * and drop everything it cached; a failure stays on screen to try again. `onEnded` runs before leaving.
 */
export function useSignOut(then: { next?: string; notice: 'signedOut' | 'invite' } = { notice: 'signedOut' }, onEnded?: () => void) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: () => api('/api/auth/logout', { method: 'POST' }),
    onSuccess: async () => {
      onEnded?.();
      // Leave the shell first: cleared while it is mounted, its session query would report an ended session.
      await navigate('/app/login', { state: then });
      queryClient.clear();
      announceSessionChange();
    },
  });
}

/** Saves the account's language (`PATCH /api/auth/me`, IDN-D17) and keeps the cached session in step. */
export function useSaveLocale() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (locale: Locale) => api('/api/auth/me', { method: 'PATCH', body: { locale } }),
    onSuccess: (_, locale) =>
      queryClient.setQueryData<Session | null>(SESSION_KEY, (s) => (s?.state === 'active' ? { ...s, user: { ...s.user, locale } } : s)),
  });
}

/**
 * Milliseconds left before an active session ends without activity, when the warning should show;
 * undefined while there is more than IDLE_WARNING_MS left or when the absolute end comes first
 * (activity cannot extend that one).
 */
export function idleWarning(session: Session | null | undefined, now: number): number | undefined {
  if (session?.state !== 'active' || session.endsAt <= session.idleEndsAt) return undefined;
  const left = session.idleEndsAt - now;
  return left <= IDLE_WARNING_MS ? Math.max(0, left) : undefined;
}

/** Milliseconds left before the end no activity extends, from END_NOTICE_MS before it; undefined earlier. */
export function endNotice(session: Session | null | undefined, now: number): number | undefined {
  if (session?.state !== 'active') return undefined;
  const left = session.endsAt - now;
  return left <= END_NOTICE_MS ? Math.max(0, left) : undefined;
}

/** m:ss for a countdown. */
export function countdown(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
