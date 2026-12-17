import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { Outlet } from 'react-router';
import { isApiError } from './api.ts';
import { SESSION_KEY } from './session.ts';

/** Never retried: an API answer (4xx, 5xx) is the answer. A network failure is tried once more. */
const retry = (failures: number, error: unknown) => !isApiError(error) && failures < 1;

// Everything under /app (SPA): server data through TanStack Query (decision 0007).
export default function AppRoot() {
  const [queryClient] = useState(() => {
    // A 401 anywhere means the session ended (idle, expired, revoked): the session query decides where to go.
    const onError = (error: unknown) => {
      if (isApiError(error, 401)) void client.invalidateQueries({ queryKey: SESSION_KEY });
    };
    const client: QueryClient = new QueryClient({
      queryCache: new QueryCache({ onError }),
      mutationCache: new MutationCache({ onError }),
      defaultOptions: { queries: { staleTime: 30_000, retry }, mutations: { retry: false } },
    });
    return client;
  });
  return (
    <QueryClientProvider client={queryClient}>
      <Outlet />
    </QueryClientProvider>
  );
}
