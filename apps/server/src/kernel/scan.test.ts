import { createServer, type Server, type Socket } from 'node:net';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { parseReply, scan, ScanError } from './scan.ts';

// What scan() does when clamd misbehaves: never a clean result. Real verdicts: scan.db.test.ts.
let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

/** A fake clamd that hands each connection to `onConnection`. */
async function fakeClamd(onConnection: (socket: Socket) => void) {
  server = createServer(onConnection);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { host: '127.0.0.1', port: address.port };
}

const codeOf = (promise: Promise<unknown>) => promise.then(() => 'resolved', (e: unknown) => (e instanceof ScanError ? e.code : e));

describe('scan against a misbehaving clamd', () => {
  it('reports clamd unreachable', async () => {
    expect(await codeOf(scan({ host: '127.0.0.1', port: 1 }, Buffer.from('x')))).toBe('scan_unavailable');
  });

  it('gives up on a clamd that never answers', async () => {
    const clamd = await fakeClamd((socket) => socket.resume());
    expect(await codeOf(scan({ ...clamd, timeoutMs: 200 }, Buffer.from('x')))).toBe('scan_unavailable');
  });

  it('reports a connection closed without an answer', async () => {
    const clamd = await fakeClamd((socket) => socket.once('data', () => socket.destroy()));
    expect(await codeOf(scan(clamd, Buffer.from('x')))).toBe('scan_unavailable');
  });

  it('never passes content it could not send whole, even when clamd already answered OK', async () => {
    const clamd = await fakeClamd((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => socket.write('stream: OK\0'));
      socket.resume();
    });
    async function* failing() {
      yield new Uint8Array(1024);
      await new Promise((resolve) => setTimeout(resolve, 50)); // the early answer arrives meanwhile
      throw new Error('storage read failed');
    }
    expect(await codeOf(scan(clamd, failing()))).toBe('scan_incomplete');
  });

  it('gives up on a source that stops producing, and cancels it', async () => {
    const clamd = await fakeClamd((socket) => socket.resume());
    let cancelled = false;
    const stalled: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
        return: () => {
          cancelled = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
    const started = performance.now();
    expect(await codeOf(scan({ ...clamd, timeoutMs: 200 }, stalled))).toBe('scan_unavailable');
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(cancelled).toBe(true);
  });

  it('leaves a stream it read whole unlocked', async () => {
    const clamd = await fakeClamd((socket) => {
      socket.on('error', () => undefined);
      let received = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        if (received.subarray(-4).equals(Buffer.alloc(4))) socket.end('stream: OK\0');
      });
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(16).fill(0x41));
        controller.close();
      },
    });
    expect(await codeOf(scan(clamd, stream))).toBe('resolved');
    expect(stream.locked).toBe(false);
  });

  it('never passes content when clamd answered before the whole of it was sent', async () => {
    const clamd = await fakeClamd((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => socket.write('stream: OK\0'));
      socket.on('end', () => socket.end());
      socket.resume();
    });
    async function* slow() {
      yield new Uint8Array(1024);
      await new Promise((resolve) => setTimeout(resolve, 50)); // the early answer arrives meanwhile
      yield new Uint8Array(1024);
    }
    expect(await codeOf(scan(clamd, slow()))).toBe('scan_incomplete');
  });

  it('cancels a stream that blocks, so its source is released', async () => {
    const clamd = await fakeClamd((socket) => socket.resume());
    let cancelled = false;
    const blocked = new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => undefined),
      cancel: () => void (cancelled = true),
    });
    const started = performance.now();
    expect(await codeOf(scan({ ...clamd, timeoutMs: 200 }, blocked))).toBe('scan_unavailable');
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(cancelled).toBe(true);
    expect(blocked.locked).toBe(false);
  });

  it('refuses an answer that is not a verdict', async () => {
    const clamd = await fakeClamd((socket) => socket.once('data', () => socket.end('stream: lstat() failed: No such file. ERROR\0')));
    expect(await codeOf(scan(clamd, Buffer.from('x')))).toBe('scan_failed');
  });
});

describe('parseReply', () => {
  it.each([
    ['stream: OK\0', { clean: true }],
    ['stream: Win.Test.EICAR_HDB-1 FOUND\0', { clean: false, signature: 'Win.Test.EICAR_HDB-1' }],
    ['stream: <script>alert(1)</script> FOUND\0', { clean: false, signature: 'unnamed' }],
  ])('reads %j', (reply, verdict) => {
    expect(parseReply(reply)).toEqual(verdict);
  });

  it.each(['stream: ok\0', 'stream: OK OK\0', '', 'PONG\0'])('refuses %j', (reply) => {
    expect(() => parseReply(reply)).toThrow(ScanError);
  });
});
