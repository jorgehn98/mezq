import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { createObjectStore, StorageError } from './storage.ts';

// How the store reports failures that the local Storage cannot produce on demand. The S3 protocol
// itself: storage.db.test.ts.
let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function fakeStorage(handler: Parameters<typeof createServer>[1], options: { deleteTimeoutMs?: number } = {}) {
  server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return createObjectStore({ endpoint: `http://127.0.0.1:${address.port}/s3`, region: 'local', accessKeyId: 'k', secretAccessKey: 's', ...options });
}

describe('the object store', () => {
  it('passes on the error of the content’s source, not a storage failure', async () => {
    const store = await fakeStorage((req, res) => {
      req.resume();
      req.on('end', () => res.end());
    });
    const sourceError = new Error('reading the upload failed');
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new Uint8Array(1024));
        } else controller.error(sourceError);
      },
    });
    await expect(store.put('quarantine', 'org/version', body)).rejects.toBe(sourceError);
  });

  it('reports a copy whose answer breaks off as a storage failure', async () => {
    const store = await fakeStorage((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/xml', 'content-length': '500' });
      res.write('<?xml version="1.0"?><CopyObjectResult>');
      setTimeout(() => res.destroy(), 20);
    });
    const copied = store.copy({ bucket: 'quarantine', key: 'a' }, { bucket: 'documents', key: 'b' });
    await expect(copied).rejects.toBeInstanceOf(StorageError);
  });

  it('lets the caller’s signal end a download midway, releasing the connection', async () => {
    let closed!: () => void;
    const connectionClosed = new Promise<void>((resolve) => (closed = resolve));
    const store = await fakeStorage((req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write(Buffer.alloc(10)); // and nothing more
      req.socket.once('close', () => closed());
    });
    const abort = new AbortController();
    const object = await store.get('documents', 'org/version', { signal: abort.signal });
    const reader = object!.body.getReader();
    await reader.read();
    abort.abort();
    await expect(reader.read()).rejects.toThrow();
    await connectionClosed;
  });

  it('gives up on a deletion that is never answered, whatever the caller’s signal', async () => {
    const store = await fakeStorage((req) => void setTimeout(() => req.socket.destroy(), 3_000), { deleteTimeoutMs: 100 });
    const started = Date.now();
    await expect(store.delete('quarantine', 'org/version')).rejects.toBeInstanceOf(StorageError);
    await expect(store.delete('quarantine', 'org/version', { signal: new AbortController().signal })).rejects.toBeInstanceOf(StorageError);
    expect(Date.now() - started).toBeLessThan(1_500);
    const abort = new AbortController();
    const stopped = store.delete('quarantine', 'org/version', { signal: abort.signal });
    abort.abort(new Error('the job stopped'));
    await expect(stopped).rejects.toThrow('the job stopped');
  });

  it('leaves the upload stream unlocked when the key is refused or storage cannot be reached', async () => {
    const body = () => new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new Uint8Array(16)) });
    const away = createObjectStore({ endpoint: 'http://127.0.0.1:1/s3', region: 'local', accessKeyId: 'k', secretAccessKey: 's' });
    const refused = body();
    await expect(away.put('quarantine', '../escape', refused)).rejects.toThrow(TypeError);
    expect(refused.locked).toBe(false);
    const unreachable = body();
    await expect(away.put('quarantine', 'org/version', unreachable)).rejects.toBeInstanceOf(StorageError);
    expect(unreachable.locked).toBe(false);
  });
});

describe('an object opened and read later', () => {
  // fetch cancels the body of a Response that was collected, and a cancelled body ends as an empty one
  // would: a report opened before its download was recorded read as altered.
  it('gives every byte even when garbage collection runs before it is read', () => {
    const script = fileURLToPath(new URL('./testing/storage-body.ts', import.meta.url));
    const child = spawnSync(process.execPath, ['--expose-gc', script], { encoding: 'utf8', timeout: 20_000 });
    expect(child.stdout.trim()).toBe('200000 of 200000 bytes; whole');
  }, 20_000);
});

describe('a deadline given to the object store', () => {
  // A child process with --expose-gc: garbage collections run while the request waits, as under the
  // test suite's load, where an AbortSignal.timeout() given to new Request() was collected and never fired.
  it('fires even when garbage collection runs and nothing else holds the signal', () => {
    const script = fileURLToPath(new URL('./testing/storage-deadline.ts', import.meta.url));
    const child = spawnSync(process.execPath, ['--expose-gc', script], { encoding: 'utf8', timeout: 20_000 });
    expect(child.stdout.trim()).toBe('put aborted; get aborted');
  }, 20_000);
});
