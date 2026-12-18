import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { adler32, storedFlate } from './flate.ts';

describe('the stored Flate streams', () => {
  it('computes Adler-32 as RFC 1950 does', () => {
    // The worked example of Adler-32: «Wikipedia» → 0x11E60398.
    expect(adler32(Buffer.from('Wikipedia'))).toBe(0x11e60398);
    expect(adler32(new Uint8Array())).toBe(1);
  });

  it.each([0, 1, 65_535, 65_536, 200_000])('gives back %i bytes through any zlib inflate, in stored blocks of at most 65 535', (size) => {
    const data = Uint8Array.from({ length: size }, (_, i) => (i * 7919) % 251);
    const stream = storedFlate(data);
    expect(Buffer.from(inflateSync(stream)).equals(Buffer.from(data))).toBe(true);
    expect(stream.length).toBe(2 + 5 * Math.max(1, Math.ceil(size / 65_535)) + size + 4);
  });
});
