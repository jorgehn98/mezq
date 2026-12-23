import { createServer } from 'node:http';
import { once } from 'node:events';
import { createObjectStore } from '../storage.ts';

// Run by storage.test.ts in a child process started with --expose-gc: an object whose body is read only
// after garbage collections, as when a query runs between opening it and sending it. Prints how many
// bytes of it arrived and how the body ended.

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error('run with --expose-gc');
const bytes = Buffer.alloc(200_000, 7);
const server = createServer((_req, res) => res.writeHead(200, { 'content-length': bytes.length }).end(bytes)).listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (address === null || typeof address === 'string') throw new Error('no port');
const store = createObjectStore({ endpoint: `http://127.0.0.1:${address.port}/s3`, region: 'local', accessKeyId: 'k', secretAccessKey: 's' });

const object = await store.get('exports', 'org/report');
if (!object) throw new Error('no object');
for (let i = 0; i < 10; i++) {
  await new Promise((resolve) => setTimeout(resolve, 10));
  gc();
}
let read = 0;
let end = 'whole';
try {
  for await (const chunk of object.body) read += chunk.length;
} catch {
  end = 'failed';
}
console.log(`${read} of ${object.size} bytes; ${end}`);
server.closeAllConnections();
server.close();
