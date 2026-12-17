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
