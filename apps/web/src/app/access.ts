import { useQueryClient } from '@tanstack/react-query';
import { isApiError } from './api.ts';
import { SESSION_KEY } from './session.ts';

/**
 * For requests made outside React Query's reads (an order, a download): the handling a refused read
 * gets from the query client (query-client.ts). A 401 means the session ended, so it is read again,
 * except a signature's `invalid_credentials`, which only refuses the secrets (its dialog reads the
 * session itself, since the fifth wrong secret ends it). A 403 or 404 may mean the access was
 * withdrawn, so the page's reads under `scope` are read again: a refused one drops what it showed.
 * The error goes on to the caller, which says it in place.
 */
export function useAccessGuard(scope: readonly unknown[]): <T>(request: Promise<T>) => Promise<T> {
  const queryClient = useQueryClient();
  return async (request) => {
    try {
      return await request;
    } catch (error) {
      if (isApiError(error, 401) && error.code !== 'invalid_credentials') void queryClient.invalidateQueries({ queryKey: SESSION_KEY });
      if (isApiError(error, 403) || isApiError(error, 404)) void queryClient.invalidateQueries({ queryKey: scope });
      throw error;
    }
  };
}
