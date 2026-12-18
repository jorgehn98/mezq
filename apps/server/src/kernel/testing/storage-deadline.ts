import { createServer } from 'node:http';
import { once } from 'node:events';
import { createObjectStore } from '../storage.ts';

// Run by storage.test.ts in a child process started with --expose-gc: a store request to a server that
// never answers, with an AbortSignal.timeout() that nothing else holds, while garbage collections run.
// Prints how each request ended; a deadline that never fires leaves it pending until the parent's timeout.

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error('run with --expose-gc');
const server = createServer(() => undefined).listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (address === null || typeof address === 'string') throw new Error('no port');
const store = createObjectStore({ endpoint: `http://127.0.0.1:${address.port}/s3`, region: 'local', accessKeyId: 'k', secretAccessKey: 's' });

async function ended(request: Promise<unknown>): Promise<string> {
  const outcome = request.then(
    () => 'answered',
    (error: unknown) => (error instanceof Error && error.name === 'TimeoutError' ? 'aborted' : 'failed'),
  );
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    gc?.();
  }
  return Promise.race([outcome, new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 3_000))]);
}

const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) });
const put = await ended(store.put('quarantine', 'org/version', stalled, { size: 10, signal: AbortSignal.timeout(500) }));
const get = await ended(store.get('documents', 'org/version', { signal: AbortSignal.timeout(500) }));
console.log(`put ${put}; get ${get}`);
server.closeAllConnections();
server.close();