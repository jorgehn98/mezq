import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifiedStream } from './verified-stream.ts';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Reads a stream to its end or error: what arrived and whether it failed. */
async function drain(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { received, failed: false };
      received += value.length;
    }
  } catch {
    return { received, failed: true };
  }
}

describe('verifiedStream', () => {
  const original = Buffer.from('Desviación 2026-041: temperatura fuera de rango.\n');
  const pieces = (...parts: Uint8Array[]) => ReadableStream.from(parts);

  it('passes the stored bytes when they match their size and hash', async () => {
    expect(await drain(verifiedStream(pieces(original.subarray(0, 7), original.subarray(7)), sha(original), original.length))).toEqual({ received: original.length, failed: false });
  });

  it('stops at the first byte past the size: not even the whole expected content leaves', async () => {
    let told = 0;
    const larger = verifiedStream(pieces(original, Buffer.from('más')), sha(original), original.length, () => {
      told++;
    });
    expect(await drain(larger)).toEqual({ received: 0, failed: true });
    expect(told).toBe(1);
  });

  it('never releases the last expected byte of a changed copy', async () => {
    const changed = Buffer.from(original);
    changed[3] = 0x21;
    const result = await drain(verifiedStream(pieces(changed.subarray(0, 10), changed.subarray(10)), sha(original), original.length));
    expect(result.failed).toBe(true);
    expect(result.received).toBeLessThan(original.length);
  });

  it('cuts only once onMismatch settled, and keeps its failure as the cause', async () => {
    const changed = Buffer.from(original);
    changed[3] = 0x21;
    const order: string[] = [];
    const recorded = verifiedStream(pieces(changed), sha(original), original.length, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('recorded');
    });
    await new Response(recorded).arrayBuffer().catch(() => order.push('cut'));
    expect(order).toEqual(['recorded', 'cut']);

    const refused = new Error('audit down');
    const failing = verifiedStream(pieces(changed), sha(original), original.length, () => Promise.reject(refused));
    await expect(new Response(failing).arrayBuffer()).rejects.toMatchObject({ code: 'integrity_mismatch', cause: refused });
  });
});
