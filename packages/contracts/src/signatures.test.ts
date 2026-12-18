import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LOCALES } from './locale.ts';
import { SIGNATURE_DECLARATION, SIGNATURE_MEANING_CODES, SIGNATURE_MEANINGS, signatureMeaningText } from './signatures.ts';

const SAMPLE = { ref: 'DEV-0001', n: 3 };

/**
 * The SHA-256 of each version's words, filled with SAMPLE: a changed word fails here and needs a new
 * version with its own entry. Entries are never edited, because a stored signature names its version.
 */
const TEXTS_BY_VERSION: Record<string, Record<number, string>> = {
  qa_review_reviewed: { 1: '514af31a50997fbb039bdfba42498ba345a2c449f0e4e4b6cf4cdaad412a3ffe' },
  qa_review_approved: { 1: 'cf7a2d7d7bbe0b9c71549632923effb11ede8242ab2183603b05b39daba3d06a' },
  declaration: { 1: '1d4a22e28a13f7939712478cd5efcb29576e156cb82b075a626b99be08f65061' },
};

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const words = (code: (typeof SIGNATURE_MEANING_CODES)[number]) => {
  const m = SIGNATURE_MEANINGS[code];
  return Object.fromEntries(LOCALES.map((l) => [l, { label: m[l].label, text: m[l].text(SAMPLE) }]));
};

describe('signature meanings', () => {
  it('give en exactly the shape of es', () => {
    for (const code of SIGNATURE_MEANING_CODES) {
      const m = SIGNATURE_MEANINGS[code];
      expect(Object.keys(m.en).sort()).toEqual(Object.keys(m.es).sort());
      expect(typeof m.en.text).toBe('function');
    }
    expect(Object.keys(SIGNATURE_DECLARATION).sort()).toEqual(['en', 'es', 'version']);
  });

  it('say that no signature closes the deviation or releases a batch', () => {
    for (const code of SIGNATURE_MEANING_CODES) {
      const { es, en } = SIGNATURE_MEANINGS[code];
      expect(es.text(SAMPLE)).toContain('no cierra la desviación');
      expect(es.text(SAMPLE)).toContain('ni libera ningún lote');
      expect(es.text(SAMPLE)).toContain('no aprueba la investigación ni la CAPA');
      expect(en.text(SAMPLE)).toContain('does not close the deviation');
      expect(en.text(SAMPLE)).toContain('or certify or release any batch');
      expect(en.text(SAMPLE)).toContain('approve the investigation or CAPA');
    }
  });

  it('fill the reference and the revision', () => {
    expect(signatureMeaningText('qa_review_approved', 1, 'en', { ref: 'DEV-0042', n: 7 })).toContain('record DEV-0042, revision 7:');
    expect(signatureMeaningText('qa_review_reviewed', 1, 'es', { ref: 'DEV-0042', n: 7 })).toContain('expediente DEV-0042, revisión 7,');
    expect(() => signatureMeaningText('qa_review_reviewed', 2, 'es', SAMPLE)).toThrow(RangeError);
  });

  it('change their words only with a new version', () => {
    for (const code of SIGNATURE_MEANING_CODES) {
      expect(sha256(words(code)), code).toBe(TEXTS_BY_VERSION[code]?.[SIGNATURE_MEANINGS[code].version]);
    }
    const { es, en } = SIGNATURE_DECLARATION;
    expect(sha256({ es, en })).toBe(TEXTS_BY_VERSION.declaration?.[SIGNATURE_DECLARATION.version]);
  });
});