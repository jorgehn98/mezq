import { connect, type Socket } from 'node:net';
import { once } from 'node:events';

/**
 * Antimalware scan with clamd over TCP (decisions 0005 and 0014), using INSTREAM: the bytes travel
 * in chunks, each preceded by its length (4 bytes, big-endian), and a zero length ends them.
 *
 * It fails closed: a verdict counts only after the whole content and the closing zero length were
 * sent, and only clamd's explicit `OK` is clean. Any answer that arrives before the closing zero
 * length was sent voids a clean verdict. An error, a lost connection, a source that fails or
 * stalls, or the deadline throw ScanError, never a clean result; a source left unfinished is
 * cancelled (a ReadableStream through its reader, which also frees a fetch body's connection).
 *
 * What clamd itself reports depends on infra/clamav/clamd.conf. Verified with ClamAV 1.5.5: content
 * past StreamMaxLength is cut with an error; archives nested past MaxRecursion, holding more than
 * MaxFiles files or encrypted come back as detections. An archive member past MaxFileSize is
 * trimmed to that size and only its head is scanned, without any alert, so archives also go
 * through files.ts (openZip), whose entry limit stays at or below MaxFileSize.
 */
export interface ClamdConfig {
  host: string;
  port: number;
  /**
   * Longest the whole scan may take, waiting for the source included. Default 150 s: above clamd's
   * MaxScanTime (120 s), so clamd's own verdict on a slow archive arrives first.
   */
  timeoutMs?: number;
}

export type ScanVerdict = { clean: true } | { clean: false; signature: string };

export type ScanErrorCode =
  /** clamd could not be reached, or the scan ran past its deadline: worth retrying. */
  | 'scan_unavailable'
  /** The content could not be sent whole: the source or the connection failed midway. */
  | 'scan_incomplete'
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
const LIMIT_REPLY = 'INSTREAM size limit exceeded. ERROR';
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
  if (text === LIMIT_REPLY) throw new ScanError('scan_limit_exceeded');
  throw new ScanError('scan_failed');
}

/** Marks a failure of the content's source, as opposed to the connection. */
class SourceFailed extends Error {}

/** The content's chunks, how to stop the source when the scan ends before it does, and how to let it go. */
interface Source {
  next(): Promise<IteratorResult<Uint8Array>>;
  cancel(): void;
  release(): void;
}

function sourceOf(content: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | Uint8Array): Source {
  if (content instanceof Uint8Array) {
    let sent = false;
    return {
      next: () => Promise.resolve(sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: content })),
      cancel: () => undefined,
      release: () => undefined,
    };
  }
  if (content instanceof ReadableStream) {
    // Through the reader: cancelling it ends a read that is still waiting, which an iterator's
    // return() would only queue behind.
    const reader = content.getReader();
    return {
      next: () => reader.read() as Promise<IteratorResult<Uint8Array>>,
      cancel: () => void reader.cancel().catch(() => undefined),
      // The caller's stream is usable (or collectable) again however the scan ended.
      release: () => reader.releaseLock(),
    };
  }
  const iterator = content[Symbol.asyncIterator]();
  return { next: () => iterator.next(), cancel: () => void Promise.resolve(iterator.return?.()).catch(() => undefined), release: () => undefined };
}

/** Scans `content`, streamed as it arrives; the caller keeps its own copy of the bytes. */
export async function scan(clamd: ClamdConfig, content: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | Uint8Array): Promise<ScanVerdict> {
  const source = sourceOf(content);
  const socket = connect({ host: clamd.host, port: clamd.port });
  socket.on('error', () => undefined);
  let reply = '';
  // Set once the closing zero length was written; an answer before it voids a clean verdict.
  let finished = false;
  let early = false;
  // The answer ends with NUL (the z- form of the command); clamd closes the connection after it.
  const answered = new Promise<void>((resolve) => {
    socket.on('data', (chunk: Buffer) => {
      if (!finished) early = true;
      reply += chunk.toString('latin1');
      if (reply.includes('\0')) resolve();
    });
    socket.once('close', () => resolve());
  });
  // Every wait, the source's included, races the deadline.
  const deadline = new ScanError('scan_unavailable');
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(deadline), clamd.timeoutMs ?? 150_000);
  });
  expired.catch(() => undefined);
  const within = <T>(promise: Promise<T>) => Promise.race([promise, expired]);
  let connected = false;
  let drained = false;

  async function transmit(): Promise<void> {
    await once(socket, 'connect');
    connected = true;
    await send(socket, Buffer.from('zINSTREAM\0'));
    for (;;) {
      let next: IteratorResult<Uint8Array>;
      try {
        next = await source.next();
      } catch {
        throw new SourceFailed();
      }
      if (next.done) break;
      for (let at = 0; at < next.value.length; at += CHUNK) {
        const part = next.value.subarray(at, at + CHUNK);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(part.length);
        await send(socket, length);
        await send(socket, part);
      }
    }
    drained = true;
    await send(socket, Buffer.alloc(4));
    finished = true;
  }

  try {
    try {
      await within(transmit());
    } catch (error) {
      if (error === deadline || !connected) throw new ScanError('scan_unavailable');
      if (error instanceof SourceFailed) throw new ScanError('scan_incomplete');
      // The connection failed while sending. clamd stops reading and answers once a stream passes
      // StreamMaxLength, then closes: that explicit error is the only answer that still counts.
      await within(answered).catch(() => undefined);
      if (reply.replace(/\0+$/, '').trim() === LIMIT_REPLY) throw new ScanError('scan_limit_exceeded');
      throw new ScanError('scan_incomplete');
    }
    await within(answered);
    if (!reply.includes('\0')) throw new ScanError('scan_unavailable');
    const verdict = parseReply(reply);
    if (early && verdict.clean) throw new ScanError('scan_incomplete');
    return verdict;
  } finally {
    clearTimeout(timer);
    socket.destroy();
    // A source still producing (the deadline, a failed send) is cancelled; its own errors are not ours.
    if (!drained) source.cancel();
    source.release();
  }
}

/** Writes respecting backpressure; throws once the connection is gone. */
async function send(socket: Socket, bytes: Uint8Array): Promise<void> {
  if (socket.destroyed) throw new ScanError('scan_incomplete');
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
  if (socket.destroyed) throw new ScanError('scan_incomplete');
}
