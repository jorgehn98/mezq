import { describe, expect, it } from 'vitest';
import { createPseudonymizer, PSEUDONYM_SCHEME_VERSION, validatePseudonymTerms } from './pseudonymize.ts';

describe('createPseudonymizer', () => {
  it('replaces each term with its marker and puts it back', () => {
    const p = createPseudonymizer(['Acme Pharma', 'PF210-26-117']);
    const text = 'Lote PF210-26-117 de Acme Pharma retenido.';
    const sent = p.forward(text);
    // Markers follow the ordered list: the lot (12 characters) before the company (11).
    expect(sent).toBe('Lote [[TERM-001]] de [[TERM-002]] retenido.');
    expect(p.reverse(sent)).toBe(text);
    expect(p.unknownMarkers()).toBe(0);
  });

  it('matches ignoring case and restores the form of the list', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    expect(p.forward('ACME PHARMA y acme pharma')).toBe('[[TERM-001]] y [[TERM-001]]');
    expect(p.reverse('[[TERM-001]] y [[TERM-001]]')).toBe('Acme Pharma y Acme Pharma');
  });

  it('prefers the longest of overlapping terms, whatever the list order', () => {
    for (const terms of [['Acme', 'Acme Pharma'], ['Acme Pharma', 'Acme']]) {
      const p = createPseudonymizer(terms);
      expect(p.forward('Acme Pharma compra a Acme.')).toBe('[[TERM-001]] compra a [[TERM-002]].');
    }
  });

  it('respects word boundaries, also around accented letters', () => {
    const p = createPseudonymizer(['Acme', 'Lía']);
    expect(p.forward('Acmetech, SuperAcme, Acme_2 y Acme.')).toBe('Acmetech, SuperAcme, Acme_2 y [[TERM-001]].');
    expect(p.forward('Lía, Líar, Dalía')).toBe('[[TERM-002]], Líar, Dalía');
  });

  it('matches a term broken by a line break or a double space', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    expect(p.forward('Acme\nPharma y Acme  Pharma')).toBe('[[TERM-001]] y [[TERM-001]]');
  });

  it('takes terms with quotes and symbols literally', () => {
    const p = createPseudonymizer(['Laboratorios "Norte"', 'C++ (lab)', 'O\'Brien']);
    const text = 'Informe de Laboratorios "Norte", C++ (lab) y O\'Brien.';
    const sent = p.forward(text);
    expect(sent).not.toMatch(/Norte|C\+\+|Brien/);
    expect(p.reverse(sent)).toBe(text);
    // In a parsed answer the restored quote is just text; it is the raw JSON it would break (stage E4).
    expect((JSON.parse(JSON.stringify({ s: p.reverse(sent) })) as { s: string }).s).toBe(text);
  });

  it('leaves an unknown marker visible and counts it', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    expect(p.reverse('[[TERM-001]] y [[TERM-007]] y [[TERM-000]]')).toBe('Acme Pharma y [[TERM-007]] y [[TERM-000]]');
    expect(p.unknownMarkers()).toBe(2);
  });

  it('is the identity with an empty list', () => {
    const p = createPseudonymizer([]);
    const text = 'Acme Pharma [[TERM-001]] café';
    expect(p.forward(text)).toBe(text);
    expect(p.reverse(text)).toBe(text);
    expect(p.enabled).toBe(false);
    expect(p.termCount).toBe(0);
  });

  it('describes the list without holding it: count, scheme and a hash of the ordered terms', () => {
    const a = createPseudonymizer(['Acme', 'Acme Pharma']);
    const b = createPseudonymizer(['Acme Pharma', 'Acme']);
    expect(a.termsSha256).toBe(b.termsSha256);
    expect(a.termsSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(a.termsSha256).not.toBe(createPseudonymizer(['Acme']).termsSha256);
    expect(a).toMatchObject({ enabled: true, termCount: 2, schemeVersion: PSEUDONYM_SCHEME_VERSION });
  });

  it('refuses an invalid list', () => {
    expect(() => createPseudonymizer(['ab'])).toThrow(TypeError);
  });
});

describe('validatePseudonymTerms', () => {
  it.each([
    ['too short', ['ab'], 'too_short'],
    ['too long', ['a'.repeat(201)], 'too_long'],
    ['surrounding spaces', [' Acme'], 'untrimmed'],
    ['a control character', ['Ac\u0000me'], 'control'],
    ['a line break', ['Acme\nPharma'], 'control'],
    ['the marker pattern', ['[[TERM-001]]'], 'marker'],
    ['the marker pattern in lowercase', ['x [[term-'], 'marker'],
    ['a duplicate ignoring case', ['Acme', 'ACME'], 'duplicate'],
    ['more than 500', Array.from({ length: 501 }, (_, i) => `term${i}`), 'too_many'],
  ])('refuses %s', (_name, terms, code) => {
    expect(validatePseudonymTerms(terms).map((i) => i.code)).toContain(code);
  });

  it('accepts 500 valid terms of 3 to 200 characters, counting code points', () => {
    expect(validatePseudonymTerms(Array.from({ length: 500 }, (_, i) => `term${i}`))).toEqual([]);
    expect(validatePseudonymTerms(['abc', 'a'.repeat(200), '😀😀😀'])).toEqual([]);
  });
});