import { POLL_HEADER } from '@mezq/contracts/auth';

/**
 * The web's only way to the API (decision 0013): same origin, JSON only, the session in its
 * HttpOnly cookie. Every state-changing request is JSON, which the server's CSRF check requires
 * (IDN-D9). A poll (POLL_HEADER) is answered as usual but never extends the session.
 */

/** An API refusal: the HTTP status, the contract's error code and, on 429, the seconds to wait. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter: number | undefined;
  constructor(status: number, code: string, retryAfter?: number) {
    super(`api ${status} ${code}`);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

interface Options {
  method?: 'GET' | 'POST';
  body?: unknown;
  /** Polling (the session countdown): answered as usual, but not counted as activity. */
  poll?: boolean;
}

export async function api<T = void>(path: string, { method = 'GET', body, poll = false }: Options = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (method !== 'GET') headers['content-type'] = 'application/json';
  if (poll) headers[POLL_HEADER] = '1';
  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let code = 'internal';
    try {
      const parsed = (await res.json()) as { error?: unknown };
      if (typeof parsed.error === 'string') code = parsed.error;
    } catch {
      // Not JSON (a proxy's page): the generic code stands.
    }
    const retry = Number(res.headers.get('retry-after'));
    throw new ApiError(res.status, code, Number.isFinite(retry) && retry > 0 ? retry : undefined);
  }
  if (res.status === 202 || res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** A query string from the set values only; undefined and empty strings are left out. */
export function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : '';
}

export const isApiError = (error: unknown, status?: number): error is ApiError =>
  error instanceof ApiError && (status === undefined || error.status === status);
