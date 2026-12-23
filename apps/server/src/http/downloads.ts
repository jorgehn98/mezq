import type { MiddlewareHandler } from 'hono';
import { errorCode } from '../kernel/error-code.ts';

// What the routes that stream a stored file share (documents' versions and exports' reports).

/**
 * Refuses HEAD with 405 before the route runs. Hono answers HEAD by running the GET, which would record
 * a download nobody received and open the object in Storage; a HEAD route of its own never runs.
 */
export const getOnly: MiddlewareHandler = async (c, next) => {
  if (c.req.method === 'HEAD') return c.body(null, 405, { Allow: 'GET' });
  await next();
};

/**
 * `body`, whose failure reaches the server's adapter as a code only. The adapter prints the error of a
 * stream that breaks midway whole, past app.onError: its message, its cause and the driver's detail. The
 * stream still fails, so the connection is cut and the client never takes the file for complete.
 */
export function codedErrors(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (error) {
        return controller.error(new Error(`download cut code=${errorCode(error)}`));
      }
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
