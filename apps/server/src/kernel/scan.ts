import { connect, type Socket } from 'node:net';
import { once } from 'node:events';

/**
 * Antimalware scan with clamd over TCP (decisions 0005 and 0014), using INSTREAM: the bytes travel
 * in chunks, each preceded by its length (4 bytes, big-endian), and a zero length ends them.
 *
 * It fails closed: only clamd's explicit `OK` is clean. With infra/clamav/clamd.conf, whatever
 * clamd skips (past a limit, encrypted, with macros) comes back as a detection; a stream past
 * StreamMaxLength, an error, a timeout or a lost connection throw ScanError, never a clean result.
 */
export interface ClamdConfig {
  host: string;
  port: number;
  /** Longest the whole scan may take, sending included. Default 120 s, clamd's MaxScanTime. */
  timeoutMs?: number;
}

export type ScanVerdict = { clean: true } | { clean: false; signature: string };

export type ScanErrorCode =
  /** clamd could not be reached, or did not answer in time: worth retrying. */
  | 'scan_unavailable'
  /** The content is longer than clamd's StreamMaxLength. */
  | 'scan_limit_exceeded'
  /** clamd answered something other than a verdict. */
  | 'scan_failed';

export class ScanError extends Error {
  readonly code: ScanErrorCode;

  constructor(code: ScanErrorCode) {
    super(code);
    this.name = 'ScanError';
    this.code = code;
  }
}

const CHUNK = 1024 * 1024;
// A signature name is stored as the rejection's detail; anything unexpected is kept generic.
const SIGNATURE = /^[A-Za-z0-9][A-Za-z0-9._:\-/]{0,199}$/;

/** Reads clamd's answer to INSTREAM; exported for its unit test. */
export function parseReply(reply: string): ScanVerdict {
  const text = reply.replace(/\0+$/, '').trim();
  if (text === 'stream: OK') return { clean: true };
  const found = /^stream: (.+) FOUND$/.exec(text);
  if (found) {
    const signature = found[1] as string;
    return { clean: false, signature: SIGNATURE.test(signature) ? signature : 'unnamed' };
  }
  if (text === 'INSTREAM size limit exceeded. ERROR') throw new ScanError('scan_limit_exceeded');
  throw new ScanError('scan_failed');
}

/** Scans `content`, streamed as it arrives; the caller keeps its own copy of the bytes. */
export async function scan(clamd: ClamdConfig, content: AsyncIterable<Uint8Array> | Uint8Array): Promise<ScanVerdict> {
  const socket = connect({ host: clamd.host, port: clamd.port });
  const timer = setTimeout(() => socket.destroy(new ScanError('scan_unavailable')), clamd.timeoutMs ?? 120_000);
  let reply = '';
  // The answer ends with NUL (the z- form of the command); clamd closes the connection after it.
  const answered = new Promise<void>((resolve) => {
    socket.on('data', (chunk: Buffer) => {
      reply += chunk.toString('latin1');
      if (reply.includes('\0')) resolve();
    });
    socket.once('close', () => resolve());
  });
  socket.on('error', () => undefined);
  try {
    try {
      await once(socket, 'connect');
      await send(socket, Buffer.from('zINSTREAM\0'));
      for await (const piece of content instanceof Uint8Array ? [content] : content) {
        for (let at = 0; at < piece.length; at += CHUNK) {
          const part = piece.subarray(at, at + CHUNK);
          const length = Buffer.alloc(4);
          length.writeUInt32BE(part.length);
          await send(socket, length);
          await send(socket, part);
        }
      }
      await send(socket, Buffer.alloc(4));
    } catch (error) {
      // clamd stops reading and answers once a stream passes StreamMaxLength: then its answer
      // decides. Any other failure while sending is not a verdict.
      if (!reply) throw error instanceof ScanError ? error : new ScanError('scan_unavailable');
    }
    await answered;
    if (!reply.includes('\0')) throw new ScanError('scan_unavailable');
    return parseReply(reply);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

/** Writes respecting backpressure; throws once the connection is gone. */
async function send(socket: Socket, bytes: Uint8Array): Promise<void> {
  if (socket.destroyed) throw new ScanError('scan_unavailable');
  if (socket.write(bytes)) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      socket.off('drain', done);
      socket.off('close', done);
      resolve();
    };
    socket.on('drain', done);
    socket.on('close', done);
  });
  if (socket.destroyed) throw new ScanError('scan_unavailable');
}
