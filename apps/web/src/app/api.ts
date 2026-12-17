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
  method?: 'GET' | 'POST' | 'PATCH';
  body?: unknown;
  /** Polling (the session countdown): answered as usual, but not counted as activity. */
  poll?: boolean;
}

/** The answer of a request that succeeded; any other status throws an ApiError with the contract's code. */
async function request(path: string, { method = 'GET', body, poll = false }: Options = {}): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (method !== 'GET') headers['content-type'] = 'application/json';
  if (poll) headers[POLL_HEADER] = '1';
  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.ok) return res;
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

export async function api<T = void>(path: string, options: Options = {}): Promise<T> {
  const res = await request(path, options);
  if (res.status === 202 || res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** The file name a Content-Disposition header offers (`attachment; filename="x.csv"`), if any. */
export function filenameFrom(disposition: string | null): string | undefined {
  const name = disposition?.match(/filename="([^"\\/]+)"/)?.[1] ?? disposition?.match(/filename=([^;\s"\\/]+)/)?.[1];
  return name || undefined;
}

/**
 * Downloads a file the API answers as an attachment (an export, a report). Fetched first, so a
 * refusal stays on the page as an ApiError instead of replacing it with an error document.
 */
export async function download(path: string, fallbackName: string): Promise<void> {
  const res = await request(path, { method: 'GET' });
  const url = URL.createObjectURL(await res.blob());
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filenameFrom(res.headers.get('content-disposition')) ?? fallbackName;
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    // The click has handed the file to the browser; the URL is no longer needed.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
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
