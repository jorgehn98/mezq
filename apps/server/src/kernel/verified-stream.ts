import { createHash } from 'node:crypto';

/**
 * Passes stored bytes through and verifies them against their recorded hash and size (DOC-D1; the
 * downloads of documents and, in E5, of exported reports). It errors as soon as more bytes than
 * `size` arrive, and holds the last chunk back until the whole content matches, so a reader never
 * receives every expected byte of a changed object; `onMismatch` hears of it once. The error carries
 * the code `integrity_mismatch`. Refusing an object whose stored size is already wrong, before
 * anything is sent, is the caller's (it knows what to audit).
 */
export function verifiedStream(body: ReadableStream<Uint8Array>, sha256: string, size: number, onMismatch: () => void = () => undefined): ReadableStream<Uint8Array> {
  const hash = createHash('sha256');
  let received = 0;
  let held: Uint8Array | undefined;
  const mismatch = () => {
    onMismatch();
    return Object.assign(new Error('stored object does not match its hash'), { code: 'integrity_mismatch' });
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.length;
        // Past the size, nothing more leaves, not even the chunk held back.
        if (received > size) throw mismatch();
        hash.update(chunk);
        if (held) controller.enqueue(held);
        held = chunk;
      },
      flush(controller) {
        if (received !== size || hash.digest('hex') !== sha256) throw mismatch();
        if (held) controller.enqueue(held);
      },
    }),
  );
}