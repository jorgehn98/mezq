import type { Server } from 'node:http';

/**
 * How long Node lets a request take to arrive, headers and body: past it the connection is cut with a
 * bare 408. Railway's edge cuts a body at the same 5 minutes, so a longer limit would change nothing.
 * The uploads end their own receipt before it, with a code the page explains (DOC-D2).
 */
export const SERVER_LIMITS = { headersTimeout: 60_000, requestTimeout: 5 * 60_000 };

/**
 * Stops accepting connections and waits for the requests in flight, up to `timeoutMs`. Idle
 * keep-alive connections are closed as soon as they go idle so they cannot hold the process
 * open; whatever is still running at the deadline is cut. Resolves true when every request
 * finished in time.
 */
export function drainHttp(server: Server, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let finished = false;
    const sweep = setInterval(() => server.closeIdleConnections(), 100);
    const deadline = setTimeout(() => {
      finished = true;
      server.closeAllConnections();
    }, timeoutMs);
    server.close(() => {
      clearInterval(sweep);
      clearTimeout(deadline);
      resolve(!finished);
    });
    server.closeIdleConnections();
  });
}
