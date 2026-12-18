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
    const p = createPseudonymizer(['Laboratorios "Norte"', 'C++ (lab)', "O'Brien"]);
    const text = "Informe de Laboratorios \"Norte\", C++ (lab) y O'Brien.";
    const sent = p.forward(text);
    expect(sent).not.toMatch(/Norte|C\+\+|Brien/);
    expect(p.reverse(sent)).toBe(text);
    // In a parsed answer the restored quote is just text; it is the raw JSON it would break (stage E4).
    expect((JSON.parse(JSON.stringify({ s: p.reverse(sent) })) as { s: string }).s).toBe(text);
  });

  it('treats typographic quotes and dashes as their ASCII forms, both ways', () => {
    const p = createPseudonymizer(["O'Brien", 'Lab "Norte"', 'PF-210']);
    // Order by length: Lab "Norte" (11), O'Brien (7), PF-210 (6).
    expect(p.forward('O’Brien, O‘Brien y O\'Brien')).toBe('[[TERM-002]], [[TERM-002]] y [[TERM-002]]');
    expect(p.forward('Lab «Norte», Lab “Norte” y Lab "Norte"')).toBe('[[TERM-001]], [[TERM-001]] y [[TERM-001]]');
    expect(p.forward('PF–210, PF—210, PF‑210 y PF-210')).toBe('[[TERM-003]], [[TERM-003]], [[TERM-003]] y [[TERM-003]]');
    const typographic = createPseudonymizer(['O’Brien']);
    expect(typographic.forward("O'Brien")).toBe('[[TERM-001]]');
  });

  it('escapes a literal marker in the input, so it is never restored as a term, and writes it back', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const text = 'El proveedor [[TERM-001]] (texto literal) y Acme Pharma; [[term-001]] queda igual.';
    const sent = p.forward(text);
    expect(sent).toBe('El proveedor [[TERM-ESC-001]] (texto literal) y [[TERM-001]]; [[term-001]] queda igual.');
    expect(p.reverse(sent)).toBe(text);
    // A literal escape in the input is escaped again, so the round trip is exact.
    expect(p.reverse(p.forward('ver [[TERM-ESC-001]]'))).toBe('ver [[TERM-ESC-001]]');
    expect(p.unknownMarkers()).toBe(0);
  });

  it('restores only markers it emitted: a valid but unsent one stays visible and counts', () => {
    const p = createPseudonymizer(['Acme Pharma', 'Beta Labs']);
    p.forward('Solo Acme Pharma aparece.');
    expect(p.reverse('[[TERM-002]] y [[TERM-001]]')).toBe('[[TERM-002]] y Acme Pharma');
    expect(p.unknownMarkers()).toBe(1);
  });

  it('leaves a marker of no term visible and counts it', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    p.forward('Acme Pharma');
    expect(p.reverse('[[TERM-001]] y [[TERM-007]] y [[TERM-000]]')).toBe('Acme Pharma y [[TERM-007]] y [[TERM-000]]');
    expect(p.unknownMarkers()).toBe(2);
  });

  it('finds a term cut between consecutive texts and marks each piece', () => {
    const p = createPseudonymizer(['Acme Pharma', 'Lote 117']);
    const [first, second] = p.forwardSequence(['Informe del proveedor Acme', 'Pharma sobre el Lote 117.']);
    expect(first).toBe('Informe del proveedor [[TERM-001]]');
    expect(second).toBe('[[TERM-001]] sobre el [[TERM-002]].');
    // Alone, each piece would leak.
    expect(p.forward('Informe del proveedor Acme')).toBe('Informe del proveedor Acme');
    expect(p.forwardSequence(['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('is the identity with an empty list', () => {
    const p = createPseudonymizer([]);
    const text = 'Acme Pharma [[TERM-001]] café';
    expect(p.forward(text)).toBe(text);
    expect(p.reverse(text)).toBe(text);
    expect(p.forwardSequence([text, text])).toEqual([text, text]);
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