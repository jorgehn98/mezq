import { POLL_HEADER } from '@mezq/contracts/auth';

/**
 * The web's only way to the API (decision 0013): same origin, JSON only, the session in its
 * HttpOnly cookie. Every state-changing request is JSON, which the server's CSRF check requires
 * (IDN-D9). A poll (POLL_HEADER) is answered as usual but never extends the session.
 */

/**
 * An API refusal: the HTTP status, the contract's error code, on 429 the seconds to wait, and the
 * refusal's whole body when it says more than its code (which term of a list, by position).
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter: number | undefined;
  readonly body: Readonly<Record<string, unknown>> | undefined;
  constructor(status: number, code: string, retryAfter?: number, body?: Record<string, unknown>) {
    super(`api ${status} ${code}`);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.body = body;
  }
}

interface Options {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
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
  let refusal: Record<string, unknown> | undefined;
  try {
    const parsed = (await res.json()) as { error?: unknown };
    if (typeof parsed.error === 'string') {
      code = parsed.error;
      refusal = parsed;
    }
  } catch {
    // Not JSON (a proxy's page): the generic code stands.
  }
  const retry = Number(res.headers.get('retry-after'));
  throw new ApiError(res.status, code, Number.isFinite(retry) && retry > 0 ? retry : undefined, refusal);
}

export async function api<T = void>(path: string, options: Options = {}): Promise<T> {
  const res = await request(path, options);
  // A 202 may carry what was accepted (an evaluation asked for) or nothing (a recovery mail).
  if (res.status === 204 || (res.status === 202 && !res.headers.get('content-type')?.startsWith('application/json'))) return undefined as T;
  return (await res.json()) as T;
}

/**
 * Sends a file's bytes to an upload URL the API gave (a document's PUT, decision 0014), reporting the
 * share sent so far. XMLHttpRequest because fetch reports no upload progress. Same origin, the session
 * in its cookie; a refusal throws an ApiError with the contract's code.
 */
export function upload(path: string, file: Blob, onProgress: (sent: number, total: number) => void, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // Cancelled before it started: nothing is sent.
    if (signal?.aborted) return reject(new ApiError(0, 'upload_cancelled'));
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', path);
    xhr.withCredentials = true;
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('accept', 'application/json');
    xhr.upload.onprogress = (event) => onProgress(event.loaded, event.lengthComputable ? event.total : file.size);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let code = 'internal';
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: unknown };
        if (typeof parsed.error === 'string') code = parsed.error;
      } catch {
        // Not JSON: the generic code stands.
      }
      reject(new ApiError(xhr.status, code));
    };
    xhr.onerror = () => reject(new ApiError(0, 'internal'));
    xhr.onabort = () => reject(new ApiError(0, 'upload_cancelled'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

/**
 * The file name a Content-Disposition header offers, if any: the exact UTF-8 one (`filename*=UTF-8''…`,
 * RFC 6266) when present, else the plain `filename="x.csv"`. Never one with a path separator.
 */
export function filenameFrom(disposition: string | null): string | undefined {
  const encoded = disposition?.match(/filename\*=UTF-8''([^;\s]+)/i)?.[1];
  let exact: string | undefined;
  try {
    exact = encoded === undefined ? undefined : decodeURIComponent(encoded);
  } catch {
    exact = undefined;
  }
  const name = (exact && !/[\\/]/.test(exact) ? exact : undefined) ?? disposition?.match(/filename="([^"\\/]+)"/)?.[1] ?? disposition?.match(/filename=([^;\s"\\/]+)/)?.[1];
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

/**
 * Whether a refused read means the user may no longer see it (the session ended, the role or the
 * membership was withdrawn, it is gone): the page drops what it showed. Anything else (the network,
 * a 5xx) is transient and the page keeps it.
 */
export const isAccessLost = (error: unknown): error is ApiError => error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404);
