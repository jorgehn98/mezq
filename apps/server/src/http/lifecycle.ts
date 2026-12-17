import type { Server } from 'node:http';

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
