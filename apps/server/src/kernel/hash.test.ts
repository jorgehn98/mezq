import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from './hash.ts';

// Vectors from RFC 8785 that fall inside the supported subset (no fractional numbers).
describe('canonicalJson (RFC 8785)', () => {
  it('serializes literals and strings as in §3.2.2, with the bytes of §3.2.4', () => {
    // The §3.2.2 sample parsed from its JSON text, without the "numbers" member (fractions).
    const sample = JSON.parse(
      '{"string": "\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/", "literals": [null, true, false]}',
    ) as unknown;
    const out = canonicalJson(sample);
    expect(out).toBe('{"literals":[null,true,false],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}');
    // §3.2.4 lists the UTF-8 bytes of the whole sample; these are its "literals" and "string" parts.
    const hex = (text: string) => Buffer.from(text, 'utf8').toString('hex').match(/../g)?.join(' ');
    expect(hex(out)).toBe(
      '7b 22 6c 69 74 65 72 61 6c 73 22 3a 5b 6e 75 6c 6c 2c 74 72 75 65 2c 66 61 6c 73 65 5d 2c ' +
        '22 73 74 72 69 6e 67 22 3a 22 e2 82 ac 24 5c 75 30 30 30 66 5c 6e 41 27 42 5c 22 5c 5c 5c 5c 5c 22 2f 22 7d',
    );
  });

  it('sorts properties by UTF-16 code units as in §3.2.3', () => {
    const sample = JSON.parse(
      '{"\\u20ac": "Euro Sign", "\\r": "Carriage Return", "\\ufb33": "Hebrew Letter Dalet With Dagesh", "1": "One", ' +
        '"\\ud83d\\ude00": "Emoji: Grinning Face", "\\u0080": "Control", "\\u00f6": "Latin Small Letter O With Diaeresis"}',
    ) as unknown;
    // Read the order from the text: Object.values would move the integer-like key "1" first.
    const order = [...canonicalJson(sample).matchAll(/:"([^"]+)"/g)].map((m) => m[1]);
    expect(order).toEqual([
      'Carriage Return',
      'One',
      'Control',
      'Latin Small Letter O With Diaeresis',
      'Euro Sign',
      'Emoji: Grinning Face',
      'Hebrew Letter Dalet With Dagesh',
    ]);
  });

  it('writes the integers of Appendix B that are safe, minus zero as 0', () => {
    expect(canonicalJson([0, -0])).toBe('[0,0]');
    expect(canonicalJson([9007199254740991, -9007199254740991])).toBe('[9007199254740991,-9007199254740991]');
  });

  it('sorts nested objects and keeps array order', () => {
    expect(canonicalJson({ b: [{ z: 1, a: 2 }, 'x'], a: { d: null, c: true } })).toBe(
      '{"a":{"c":true,"d":null},"b":[{"a":2,"z":1},"x"]}',
    );
  });

  it.each([
    ['NaN (§3.2.2.3)', Number.NaN],
    ['Infinity (§3.2.2.3)', Number.POSITIVE_INFINITY],
    ['a fraction', 4.5],
    ['an integer beyond 2^53 - 1', 9007199254740992],
    ['a lone surrogate (§3.2.2.2)', '\udead'],
    ['a lone surrogate in a key', { ['\udead']: 1 }],
    ['undefined', { a: undefined }],
    // eslint-disable-next-line no-sparse-arrays -- the hole is the case under test
    ['a hole', [1, , 3]],
    ['a bigint', 1n],
    ['a date', new Date(0)],
    ['a class instance', new (class Thing {})()],
    ['a function', () => 1],
  ])('rejects %s', (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });

  it('names the path in errors but never the value', () => {
    expect(() => canonicalJson({ secret: [1, 'x', 0.5] })).toThrow('$.secret[2] is not a safe integer');
    expect(() => canonicalJson({ secret: [1, 'x', 0.5] })).not.toThrow(/0\.5/);
  });
});

describe('sha256Hex', () => {
  it('hashes the UTF-8 bytes (FIPS 180-2 "abc" vector)', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
