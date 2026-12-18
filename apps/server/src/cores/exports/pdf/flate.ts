// The FlateDecode streams of the report (EXP-D4), written by hand: a zlib stream (RFC 1950) whose
// deflate data (RFC 1951) is stored blocks, without compression. node:zlib's deflate is not part
// of the bytes any more: its output changes with the zlib Node links (the one Node bundles in CI and
// in the image, zlib-ng in Fedora's Node), and the same model has to give the same SHA-256
// everywhere. Any reader inflates these streams.

/** The largest stored block deflate allows. */
const BLOCK = 0xffff;

/** `data` as a zlib stream of stored deflate blocks: a header, blocks of at most 65 535 bytes, and the Adler-32 of `data`. */
export function storedFlate(data: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(data.length / BLOCK));
  const out = new Uint8Array(2 + blocks * 5 + data.length + 4);
  // CMF 0x78 (deflate, 32 KiB window), FLG 0x01 (no dictionary, fastest level; 0x7801 is a multiple of 31).
  out[0] = 0x78;
  out[1] = 0x01;
  let at = 2;
  for (let i = 0; i < blocks; i++) {
    const chunk = data.subarray(i * BLOCK, (i + 1) * BLOCK);
    out[at] = i === blocks - 1 ? 1 : 0; // BFINAL on the last block, BTYPE 00 (stored)
    out[at + 1] = chunk.length & 0xff;
    out[at + 2] = chunk.length >>> 8;
    out[at + 3] = ~chunk.length & 0xff;
    out[at + 4] = (~chunk.length >>> 8) & 0xff;
    out.set(chunk, at + 5);
    at += 5 + chunk.length;
  }
  new DataView(out.buffer).setUint32(at, adler32(data));
  return out;
}

/** Adler-32 (RFC 1950, 9). */
export function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + (data[i] as number)) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}
