import type { SessionResponse } from '@mezq/contracts/auth';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { api, isApiError } from './api.ts';

export const SESSION_KEY = ['session'] as const;

/** How often the open app polls its session; polls never extend it (IDN-D4). */
export const SESSION_POLL_MS = 60_000;
/** The inactivity warning shows this long before the session ends without activity. */
export const IDLE_WARNING_MS = 2 * 60_000;

/**
 * The current session, or null without one (401). Fetched as a poll: reading the session is not
 * activity, so the countdown never keeps itself alive.
 */
export function useSession(poll = false) {
  return useQuery({
    queryKey: SESSION_KEY,
    queryFn: async () => {
      try {
        return await api<SessionResponse>('/api/auth/session', { poll: true });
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

/** Ends the session on the server and leaves nothing of it in the cache. */
export function useSignOut() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: () => api('/api/auth/logout', { method: 'POST' }),
    onSettled: async () => {
      // Leave the shell first: cleared while it is mounted, its session query would report an ended session.
      await navigate('/app/login', { state: { notice: 'signedOut' } });
      queryClient.clear();
    },
  });
}

/**
 * Milliseconds left before an active session ends without activity, when the warning should show;
 * undefined while there is more than IDLE_WARNING_MS left or when the absolute end comes first
 * (activity cannot extend that one).
 */
export function idleWarning(session: SessionResponse | null | undefined, now: number): number | undefined {
  if (session?.state !== 'active') return undefined;
  const idle = Date.parse(session.idleExpiresAt);
  if (Date.parse(session.expiresAt) <= idle) return undefined;
  const left = idle - now;
  return left <= IDLE_WARNING_MS ? Math.max(0, left) : undefined;
}

/** m:ss for a countdown. */
export function countdown(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
