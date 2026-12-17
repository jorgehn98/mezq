import { createHash } from 'node:crypto';
import type { DocumentFormat } from '@mezq/contracts/documents';
import { SNIFF_BYTES, sniff, type SniffedFormat } from '../../kernel/files.ts';

/** Why the bytes of an upload were refused while they arrived (DOC-D2). */
export class IntakeError extends Error {
  readonly code: 'size_mismatch' | 'unsupported_format';

  constructor(code: IntakeError['code']) {
    super(code);
    this.name = 'IntakeError';
    this.code = code;
  }
}

const EXPECTED: Record<DocumentFormat, SniffedFormat> = { pdf: 'pdf', docx: 'zip', txt: 'text' };

/**
 * Passes an upload's bytes through as they arrive, so they stream on to the quarantine bucket, while
 * it counts them, hashes them and checks that the first bytes are the declared format. More bytes
 * than `size`, fewer, or another format error the stream (IntakeError, also kept in `refusal`), which
 * aborts the upload before storage keeps anything.
 */
export function intakeStream(size: number, format: DocumentFormat): { stream: TransformStream<Uint8Array, Uint8Array>; refusal: () => IntakeError | undefined; digest: () => string } {
  const hash = createHash('sha256');
  const head: Uint8Array[] = [];
  let headBytes = 0;
  let received = 0;
  let sniffed = false;
  let refused: IntakeError | undefined;
  let digest: string | undefined;
  const headSize = Math.min(SNIFF_BYTES, size);
  const refuse = (code: IntakeError['code']) => {
    refused = new IntakeError(code);
    throw refused;
  };
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.length;
      if (received > size) refuse('size_mismatch');
      if (!sniffed) {
        head.push(chunk);
        headBytes += chunk.length;
        if (headBytes >= headSize) {
          sniffed = true;
          if (sniff(Buffer.concat(head).subarray(0, headSize)) !== EXPECTED[format]) refuse('unsupported_format');
        }
      }
      hash.update(chunk);
      controller.enqueue(chunk);
    },
    flush() {
      if (received !== size) refuse('size_mismatch');
      digest = hash.digest('hex');
    },
  });
  return {
    stream,
    /** Why the bytes were refused, once the stream errored for that reason. */
    refusal: () => refused,
    /** The SHA-256 of all `size` bytes; only after the stream ended without a refusal. */
    digest: () => {
      if (digest === undefined) throw new Error('the upload has not ended');
      return digest;
    },
  };
}

/**
 * Passes a stored version's bytes through and verifies them against its recorded hash and size
 * (DOC-D1): the last chunk is held back until the whole content matches, so a reader of a changed
 * object never receives all of it, and the stream errors instead.
 */
export function verifiedStream(body: ReadableStream<Uint8Array>, sha256: string, size: number): ReadableStream<Uint8Array> {
  const hash = createHash('sha256');
  let received = 0;
  let held: Uint8Array | undefined;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.length;
        hash.update(chunk);
        if (held) controller.enqueue(held);
        held = chunk;
      },
      flush(controller) {
        if (received !== size || hash.digest('hex') !== sha256) throw Object.assign(new Error('stored version does not match its hash'), { code: 'integrity_mismatch' });
        if (held) controller.enqueue(held);
      },
    }),
  );
}