import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { isAccessLost, isApiError } from './api.ts';
import { SESSION_KEY } from './session.ts';

/** Never retried: an API answer (4xx, 5xx) is the answer. A network failure is tried once more. */
const retry = (failures: number, error: unknown) => !isApiError(error) && failures < 1;

/**
 * The app's query client (decision 0007). Two rules hold for every query:
 * - A 401 means the session ended (idle, expired, revoked): the session query decides where to go.
 * - A refusal that withdraws access (401, 403, 404) drops what the query held, so no later failure
 *   (a 503, the network) shows it again: only a new read the API allows brings it back. A transient
 *   failure keeps the data, so a page and its draft survive it.
 */
export function createQueryClient(): QueryClient {
  const onError = (error: unknown) => {
    if (isApiError(error, 401)) void client.invalidateQueries({ queryKey: SESSION_KEY });
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        // Called once the query is in error: its data goes, its error stays.
        if (isAccessLost(error)) query.setState({ ...query.state, data: undefined, dataUpdatedAt: 0 });
        onError(error);
      },
    }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: { queries: { staleTime: 30_000, retry }, mutations: { retry: false } },
  });
  return client;
}