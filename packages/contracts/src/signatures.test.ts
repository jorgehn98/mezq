import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LOCALES } from './locale.ts';
import {
  SIGNATURE_DECLARATION_VERSION,
  SIGNATURE_DECLARATIONS,
  SIGNATURE_MEANING_CODES,
  SIGNATURE_MEANING_VERSION,
  SIGNATURE_MEANINGS,
  signatureDeclaration,
  signatureMeaning,
  signatureMeaningText,
  type SignatureMeaningVersion,
} from './signatures.ts';

const SAMPLE = { ref: 'DEV-0001', n: 3 };

/**
 * The SHA-256 of each version's words, filled with SAMPLE: a changed word fails here and needs a new
 * version with its own entry. Entries are never edited, because a stored signature names its version.
 */
const TEXTS_BY_VERSION: Record<string, Record<number, string>> = {
  qa_review_reviewed: { 1: 'bca700b01b9f5ff0cbf7d1972c84a77bdb06a56a16401595d5fbe4cc93ce5390' },
  qa_review_approved: { 1: 'b40efbf56cba755d039b21bf0cf0290a17f64c46e4fdcc3ea7c5a0bf8165e3be' },
  declaration: { 1: '8519f3a77afc82eb0b7bac01e9fdbba926f13f555146614d0dab5255d22a9fc5' },
};

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const words = (m: SignatureMeaningVersion) => Object.fromEntries(LOCALES.map((l) => [l, { label: m[l].label, text: m[l].text(SAMPLE) }]));
const versionsOf = (code: (typeof SIGNATURE_MEANING_CODES)[number]) => Object.entries(SIGNATURE_MEANINGS[code] as Record<string, SignatureMeaningVersion>);

describe('signature meanings', () => {
  it('give en exactly the shape of es in every version', () => {
    for (const code of SIGNATURE_MEANING_CODES) {
      for (const [, m] of versionsOf(code)) {
        expect(Object.keys(m.en).sort()).toEqual(Object.keys(m.es).sort());
        expect(typeof m.en.text).toBe('function');
      }
    }
    for (const d of Object.values(SIGNATURE_DECLARATIONS)) expect(Object.keys(d).sort()).toEqual([...LOCALES].sort());
  });

  it('say in every version that no signature closes the deviation or releases a batch', () => {
    for (const code of SIGNATURE_MEANING_CODES) {
      for (const [, { es, en }] of versionsOf(code)) {
        expect(es.text(SAMPLE)).toContain('no cierra la desviación');
        expect(es.text(SAMPLE)).toContain('ni libera ningún lote');
        expect(es.text(SAMPLE)).toContain('no aprueba la investigación ni la CAPA');
        expect(es.text(SAMPLE)).toContain('revisión QA asistida por IA del expediente DEV-0001, revisión 3');
        expect(en.text(SAMPLE)).toContain('does not close the deviation');
        expect(en.text(SAMPLE)).toContain('or certify or release any batch');
        expect(en.text(SAMPLE)).toContain('approve the investigation or CAPA');
        expect(en.text(SAMPLE)).toContain('AI-assisted QA review of case DEV-0001, revision 3');
        expect(en.text(SAMPLE)).not.toMatch(/\brecord DEV/);
      }
    }
  });

  it('give the current version of each meaning and of the declaration', () => {
    for (const code of SIGNATURE_MEANING_CODES) expect(() => signatureMeaning(code, SIGNATURE_MEANING_VERSION[code])).not.toThrow();
    expect(signatureDeclaration(SIGNATURE_DECLARATION_VERSION, 'es')).toBe(SIGNATURE_DECLARATIONS[1].es);
  });

  it('fill the reference and the revision, and refuse a version Mezq does not hold', () => {
    expect(signatureMeaningText('qa_review_approved', 1, 'en', { ref: 'DEV-0042', n: 7 })).toContain('case DEV-0042, revision 7:');
    expect(signatureMeaningText('qa_review_reviewed', 1, 'es', { ref: 'DEV-0042', n: 7 })).toContain('expediente DEV-0042, revisión 7,');
    expect(() => signatureMeaningText('qa_review_reviewed', 2, 'es', SAMPLE)).toThrow(RangeError);
    expect(() => signatureDeclaration(2, 'en')).toThrow(RangeError);
  });

  it('change their words only with a new version', () => {
    for (const code of SIGNATURE_MEANING_CODES) {
      for (const [version, m] of versionsOf(code)) expect(sha256(words(m)), `${code} v${version}`).toBe(TEXTS_BY_VERSION[code]?.[Number(version)]);
    }
    for (const [version, d] of Object.entries(SIGNATURE_DECLARATIONS)) expect(sha256(d), `declaration v${version}`).toBe(TEXTS_BY_VERSION.declaration?.[Number(version)]);
  });
});