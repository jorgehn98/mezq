import { describe, expect, it } from 'vitest';
import { createPseudonymizer, firstTermIn, PSEUDONYM_SCHEME_VERSION, pseudonymTermsSha256, TYPOGRAPHIC_EQUIVALENTS, validatePseudonymTerms } from './pseudonymize.ts';

/** Sends `text` and restores `answer` the way an evaluation does: the restorer knows only what was sent. */
const roundTrip = (p: ReturnType<typeof createPseudonymizer>, text: string, answer?: (sent: string) => string) => {
  const sent = p.forward(text);
  const restorer = p.restorer([sent]);
  return { sent, back: restorer.reverse(answer ? answer(sent) : sent), restorer };
};

describe('createPseudonymizer', () => {
  it('replaces each term with its marker and puts it back', () => {
    const p = createPseudonymizer(['Acme Pharma', 'PF210-26-117']);
    const text = 'Lote PF210-26-117 de Acme Pharma retenido.';
    const { sent, back, restorer } = roundTrip(p, text);
    // Markers follow the ordered list: the lot (12 characters) before the company (11).
    expect(sent).toBe('Lote [[TERM-001]] de [[TERM-002]] retenido.');
    expect(back).toBe(text);
    expect(restorer.unknownMarkers()).toBe(0);
  });

  it('matches ignoring case and restores the form of the list', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const { sent, back } = roundTrip(p, 'ACME PHARMA y acme pharma');
    expect(sent).toBe('[[TERM-001]] y [[TERM-001]]');
    expect(back).toBe('Acme Pharma y Acme Pharma');
  });

  it('prefers the longest of overlapping terms, whatever the list order', () => {
    for (const terms of [['Acme', 'Acme Pharma'], ['Acme Pharma', 'Acme']]) {
      const p = createPseudonymizer(terms);
      expect(p.forward('Acme Pharma compra a Acme.')).toBe('[[TERM-001]] compra a [[TERM-002]].');
    }
  });

  it('respects word boundaries, also around accented letters', () => {
    const p = createPseudonymizer(['Acme', 'Lía']);
    expect(p.forward('Acmetech, SuperAcme, Acme2 y Acme.')).toBe('Acmetech, SuperAcme, Acme2 y [[TERM-001]].');
    expect(p.forward('Lía, Líar, Dalía')).toBe('[[TERM-002]], Líar, Dalía');
  });

  it('takes an underscore for a boundary: file names, user names and fill-in lines', () => {
    const p = createPseudonymizer(['García']);
    expect(p.forward('Registro_García_2026-12.pdf, QA_García, ____García____ y García_2')).toBe('Registro_[[TERM-001]]_2026-12.pdf, QA_[[TERM-001]], ____[[TERM-001]]____ y [[TERM-001]]_2');
    expect(roundTrip(p, 'x_García_y').back).toBe('x_García_y');
  });

  it('replaces everything any of several overlapping terms covers, named by the longest', () => {
    // By length: Pérez Hermanos S.A. (19), Laboratorios Pérez (18), García López (12), Ana García (10).
    const p = createPseudonymizer(['Laboratorios Pérez', 'Pérez Hermanos S.A.', 'Ana García', 'García López']);
    expect(p.forward('fabricado por Laboratorios Pérez Hermanos S.A. en 2026')).toBe('fabricado por [[TERM-001]] en 2026');
    expect(p.forward('Firma: Ana García López.')).toBe('Firma: [[TERM-003]].');
    // A chain: each overlaps the next, the first and the last do not touch.
    expect(createPseudonymizer(['uno dos', 'dos tres cuatro', 'cuatro cinco']).forward('cero uno dos tres cuatro cinco seis')).toBe('cero [[TERM-001]] seis');
    // Side by side is not overlapping: each keeps its marker.
    expect(p.forward('Ana García, García López')).toBe('[[TERM-004]], [[TERM-003]]');
    // Cut by a chunk boundary, each piece is covered whole.
    expect(p.forwardSequence(['por Laboratorios', 'Pérez Hermanos', 'S.A. hoy'])).toEqual(['por [[TERM-001]]', '[[TERM-001]]', '[[TERM-001]] hoy']);
  });

  it('matches a term with an invisible character inside it, and leaves the ones outside', () => {
    const p = createPseudonymizer(['García', 'Acme Pharma']);
    // Soft hyphen, zero width space, word joiner and a bidirectional mark.
    expect(p.forward('Gar\u00adcía, G\u200barcía, Garcí\u2060a y García\u200e.')).toBe('[[TERM-002]], [[TERM-002]], [[TERM-002]] y [[TERM-002]]\u200e.');
    expect(p.forward('Acme\u200b Pharma y Acme \u200b Pharma')).toBe('[[TERM-001]] y [[TERM-001]]');
    expect(p.forward('sin\u00ad términos')).toBe('sin\u00ad términos');
  });

  it('matches a term broken by a line break or a double space', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    expect(p.forward('Acme\nPharma y Acme  Pharma')).toBe('[[TERM-001]] y [[TERM-001]]');
  });

  it('takes terms with quotes and symbols literally', () => {
    const p = createPseudonymizer(['Laboratorios "Norte"', 'C++ (lab)', "O'Brien"]);
    const text = "Informe de Laboratorios \"Norte\", C++ (lab) y O'Brien.";
    const { sent, back } = roundTrip(p, text);
    expect(sent).not.toMatch(/Norte|C\+\+|Brien/);
    expect(back).toBe(text);
    // In a parsed answer the restored quote is just text; it is the raw JSON it would break (stage E4).
    expect((JSON.parse(JSON.stringify({ s: back })) as { s: string }).s).toBe(text);
  });

  it('treats typographic quotes and dashes as their ASCII forms, both ways', () => {
    const p = createPseudonymizer(["O'Brien", 'Lab "Norte"', 'PF-210']);
    // Order by length: Lab "Norte" (11), O'Brien (7), PF-210 (6).
    expect(p.forward('O’Brien, O‘Brien y O\'Brien')).toBe('[[TERM-002]], [[TERM-002]] y [[TERM-002]]');
    expect(p.forward('Lab «Norte», Lab “Norte” y Lab "Norte"')).toBe('[[TERM-001]], [[TERM-001]] y [[TERM-001]]');
    expect(p.forward('PF–210, PF—210, PF‑210 y PF-210')).toBe('[[TERM-003]], [[TERM-003]], [[TERM-003]] y [[TERM-003]]');
    expect(createPseudonymizer(['O’Brien']).forward("O'Brien")).toBe('[[TERM-001]]');
  });

  it.each([
    ['hyphen', '\u2010'],
    ['non-breaking hyphen', '\u2011'],
    ['figure dash', '\u2012'],
    ['horizontal bar', '\u2015'],
    ['minus sign', '\u2212'],
  ])('takes the %s for a dash, in the text and in the list', (_name, dash) => {
    expect(createPseudonymizer(['PF210-26-117']).forward(`Lote PF210${dash}26${dash}117.`)).toBe('Lote [[TERM-001]].');
    expect(createPseudonymizer([`PF210${dash}26${dash}117`]).forward('Lote PF210-26-117.')).toBe('Lote [[TERM-001]].');
    // As a marker's dash it is escaped too: verification takes both for the same text.
    expect(createPseudonymizer(['Acme']).forward(`[[TERM${dash}001]]`)).toBe(`[[TERM${dash}ESC-001]]`);
  });

  it.each([
    ['reversed quotation mark', '\u201b'],
    ['acute accent', '\u00b4'],
    ['modifier letter apostrophe', '\u02bc'],
    ['prime', '\u2032'],
  ])('takes the %s for an apostrophe, also right after a term', (_name, apostrophe) => {
    expect(createPseudonymizer(["O'Brien"]).forward(`Firma O${apostrophe}Brien.`)).toBe('Firma [[TERM-001]].');
    expect(createPseudonymizer(['Acme']).forward(`Acme${apostrophe}s site`)).toBe(`[[TERM-001]]${apostrophe}s site`);
  });

  it('takes for a dash every character Unicode calls one, and for an apostrophe its fullwidth form and the grave accent', () => {
    const dashes: string[] = ['\u2043', '\u2212'];
    for (let c = 0; c <= 0x10ffff; c++) if (/\p{Pd}/u.test(String.fromCodePoint(c)) && c !== 0x2d) dashes.push(String.fromCodePoint(c));
    expect(dashes.length).toBeGreaterThan(20);
    expect(dashes.filter((d) => TYPOGRAPHIC_EQUIVALENTS[d] !== '-').map((d) => d.codePointAt(0)?.toString(16))).toEqual([]);
    const lot = createPseudonymizer(['PF210-26-117']);
    for (const d of dashes) {
      expect(lot.forward(`Lote PF210${d}26${d}117.`), d.codePointAt(0)?.toString(16)).toBe('Lote [[TERM-001]].');
      // A literal marker written with it is still no marker.
      expect(lot.forward(`[[TERM${d}001]]`)).toBe(`[[TERM${d}ESC-001]]`);
    }
    for (const a of ['\uff07', '\u0060']) expect(createPseudonymizer(["O'Brien"]).forward(`O${a}Brien`)).toBe('[[TERM-001]]');
  });

  it('matches a letter kept apart from its accent by an invisible character, in every path', () => {
    const p = createPseudonymizer(['García', '각하님']);
    for (const text of ['Garci\u200b\u0301a', 'Garci\u00ad\u200d\u0301a', 'Garci\u0301a', 'Gar\ufe0fcía', 'Gar\u034fcía']) {
      expect(p.forward(`Firma ${text}.`), JSON.stringify(text)).toBe('Firma [[TERM-001]].');
      expect(firstTermIn(['Acme', 'García'], `Alta de ${text}`)).toBe(1);
    }
    expect(p.forward('\u1100\u200b\u1161\u11a8하님')).toBe('[[TERM-002]]');
    // Another letter is another word: neither its accent nor a mark that composes with nothing is dropped.
    expect(p.forward('Garcia, Garcí\u200ba\u0327')).toBe('Garcia, Garcí\u200ba\u0327');
  });

  it('takes a long run of marks in linear time', () => {
    const p = createPseudonymizer(['García']);
    const started = performance.now();
    expect(p.forward(`e${'\u0301\u200b'.repeat(200_000)} García`).endsWith(' [[TERM-001]]')).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('takes no invisible character, emoji or note mark beside a term for a letter of its word', () => {
    const terms = ['Acme Pharma', 'García López', 'Beta™\ufe0f', 'Gamma\ufe0f'];
    const p = createPseudonymizer(terms);
    for (const name of ['Acme Pharma', 'García López', 'Beta™\ufe0f', 'Beta™', 'Gamma', 'Gamma\ufe0f']) {
      const index = terms.findIndex((t) => t.startsWith(name.replace('\ufe0f', '')));
      for (const edge of ['⚠️', '✔️', '1️⃣', '👨‍👩‍👧', '🏴\u{e0067}\u{e007f}', '\ufe0f', '\u034f', '\u{e0101}', '\u200b', '\u3164', '™\u0308', '¹', '①']) {
        for (const text of [`${edge}${name} avisó`, `avisó ${name}${edge}`, `${edge}${name}${edge}`]) {
          // A mark written on the term's last letter makes it another letter.
          expect(p.forward(text), JSON.stringify(text)).toMatch(/\[\[TERM-00\d\]\]/);
          expect(firstTermIn(terms, text), JSON.stringify(text)).toBe(index);
        }
      }
    }
    // The edges of a term are its visible ones: a selector after it does not open it to longer words.
    expect(p.forward('Gammagrafía, SuperGamma, Acme Pharmacia, x\u0323Gamma')).toBe('Gammagrafía, SuperGamma, Acme Pharmacia, x\u0323Gamma'.normalize('NFC'));
  });

  it('leaves no term in clear, whatever invisible characters, decomposition, dashes, apostrophes, spaces or case it is written with', () => {
    const terms = ['María García-López', "O'Brien & Hijos", 'Muñoz Peña', 'PF210-26-117', 'Ångström Việt', 'Zürich'];
    const p = createPseudonymizer(terms);
    const ordered = [...terms].sort((a, b) => [...b].length - [...a].length);
    let seed = 20261223;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const pick = (s: readonly string[]) => s[random(s.length)] as string;
    const invisible = ['\u00ad', '\u200b', '\u200c', '\u200d', '\u2060', '\u200e', '\u202a', '\u202c', '\ufeff', '\u061c', '\u{e0041}', '\ufe0f', '\u034f', '\u{e0101}'];
    const edges = ['', '', ...invisible, '⚠️', '✔️', '1️⃣', '👨‍👩‍👧', '👍🏽', '™\ufe0f', '¹'];
    const like = (ascii: string) => [ascii, ...Object.keys(TYPOGRAPHIC_EQUIVALENTS).filter((c) => TYPOGRAPHIC_EQUIVALENTS[c] === ascii)];
    for (let i = 0; i < 20_000; i++) {
      const term = pick(terms);
      const characters = [...term].flatMap((c) => {
        const cased = random(3) === 0 ? c.toUpperCase() : c;
        if (c === '-' || c === "'") return [pick(like(c))];
        if (c === ' ') return [pick([' ', '\n', '\u00a0', '  '])];
        return random(2) === 0 ? [...cased.normalize('NFD')] : [cased];
      });
      const written = characters.map((c, k) => (k > 0 && random(3) === 0 ? pick(invisible) + c : c)).join('');
      const marker = `[[TERM-00${ordered.indexOf(term) + 1}]]`;
      const [left, right] = [pick(edges), pick(edges)];
      const text = `x ${left}${written}${right} y`;
      // What touches the term stays, except an invisible character before a mark of its last letter.
      if (p.forward(text) !== `x ${left}${marker}${right} y` || firstTermIn(terms, text) !== terms.indexOf(term)) {
        expect.fail(`${term} in ${JSON.stringify(text)} gave ${JSON.stringify(p.forward(text))}`);
      }
    }
  });

  it('protects a term written inside a literal marker, and still gives the text back exactly', () => {
    const p = createPseudonymizer(['TERM-210']);
    const { sent, back } = roundTrip(p, 'ver [[TERM-210]] y [[TERM-001]]');
    expect(sent).toBe('ver [[[[TERM-001]]]] y [[TERM-ESC-001]]');
    expect(back).toBe('ver [[TERM-210]] y [[TERM-001]]');
  });

  it('ignores case as Unicode folds it one character to one', () => {
    expect(createPseudonymizer(['ΟΔΥΣΣΕΥΣ', 'Straße', 'Işık']).forward('οδυσσευς, STRAẞE, STRASSE, Işık, Isik')).toBe('[[TERM-001]], [[TERM-002]], STRASSE, [[TERM-003]], Isik');
    expect(createPseudonymizer(['𐐀𐐁𐐂']).forward('x 𐐨𐐩𐐪 y')).toBe('x [[TERM-001]] y');
  });

  it('escapes every form of a literal marker prefix, keeps its form, and gets it back exactly', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const text = 'Proveedor [[TERM-001]], [[term-001]], [[Term‑001]] (U+2011) y [[TERM—001]]; Acme Pharma.';
    const { sent, back, restorer } = roundTrip(p, text);
    expect(sent).toBe('Proveedor [[TERM-ESC-001]], [[term-ESC-001]], [[Term‑ESC-001]] (U+2011) y [[TERM—ESC-001]]; [[TERM-001]].');
    expect(back).toBe(text);
    // A literal escape in the input is escaped again, so the round trip stays exact.
    expect(roundTrip(p, 'ver [[TERM-ESC-001]] y [[term-esc-002]]').back).toBe('ver [[TERM-ESC-001]] y [[term-esc-002]]');
    expect(restorer.unknownMarkers()).toBe(0);
  });

  it('restores only markers found in the texts sent: one that was not sent stays visible and counts', () => {
    const p = createPseudonymizer(['Acme Pharma', 'Beta Labs']);
    const restorer = p.restorer([p.forward('Solo Acme Pharma aparece.')]);
    expect([...restorer.restorable]).toEqual([0]);
    expect(restorer.reverse('[[TERM-002]] y [[TERM-001]]')).toBe('[[TERM-002]] y Acme Pharma');
    expect(restorer.unknownMarkers()).toBe(1);
  });

  it('leaves a marker of no term, or not in its exact form, visible and counts it', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const restorer = p.restorer([p.forward('Acme Pharma')]);
    expect(restorer.reverse('[[TERM-001]] y [[TERM-007]] y [[TERM-000]] y [[term-001]]')).toBe('Acme Pharma y [[TERM-007]] y [[TERM-000]] y [[term-001]]');
    expect(restorer.unknownMarkers()).toBe(3);
    // Any dash verification unifies with `-` is a marker's form too: counted, never restored.
    expect(restorer.reverse('[[TERM—001]], [[TERM–001]] y [[TERM‑001]]')).toBe('[[TERM—001]], [[TERM–001]] y [[TERM‑001]]');
    expect(restorer.unknownMarkers()).toBe(6);
  });

  it('holds no state: a restorer built from scratch from the same texts restores the same', () => {
    const sent = createPseudonymizer(['Acme Pharma', 'Beta Labs']).forwardSequence(['Acme Pharma y Beta', 'Labs.']);
    const answer = '[[TERM-002]] cita a [[TERM-001]] y [[TERM-003]].';
    const first = createPseudonymizer(['Beta Labs', 'Acme Pharma']).restorer(sent);
    const second = createPseudonymizer(['Acme Pharma', 'Beta Labs']).restorer([...sent]);
    expect(first.reverse(answer)).toBe('Beta Labs cita a Acme Pharma y [[TERM-003]].');
    expect(second.reverse(answer)).toBe(first.reverse(answer));
  });

  it('finds a term cut between consecutive texts and marks each piece', () => {
    const p = createPseudonymizer(['Acme Pharma', 'Lote 117']);
    const [first, second] = p.forwardSequence(['Informe del proveedor Acme', 'Pharma sobre el Lote 117.']);
    expect(first).toBe('Informe del proveedor [[TERM-001]]');
    expect(second).toBe('[[TERM-001]] sobre el [[TERM-002]].');
    // Alone, each piece would leak.
    expect(p.forward('Informe del proveedor Acme')).toBe('Informe del proveedor Acme');
    // A term across three texts marks the middle one whole; texts without terms stay as they are.
    expect(createPseudonymizer(['Acme Pharma Labs']).forwardSequence(['x Acme', 'Pharma', 'Labs y', 'z'])).toEqual(['x [[TERM-001]]', '[[TERM-001]]', '[[TERM-001]] y', 'z']);
    expect(p.forwardSequence(['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('is the identity with an empty list', () => {
    const p = createPseudonymizer([]);
    const text = 'Acme Pharma [[TERM-001]] café';
    expect(p.forward(text)).toBe(text);
    expect(p.restorer([text]).reverse(text)).toBe(text);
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
describe('firstTermIn', () => {
  it('finds the first term of the list a text names, with the pseudonymizer’s equivalences, also inside a literal marker', () => {
    const terms = ['Acme Pharma', "O'Brien", 'TERM-210'];
    expect(firstTermIn(terms, 'Cliente O’Brien y ACME\npharma')).toBe(0);
    expect(firstTermIn(terms, 'Cliente O’Brien')).toBe(1);
    expect(firstTermIn(terms, 'Alta de [[TERM—210]]')).toBe(2);
    expect(firstTermIn(terms, 'Acme Pharmaceuticals y TERM-2100')).toBe(-1);
    // The forms the pseudonymizer replaces are found here too.
    expect(firstTermIn(terms, 'Alta de QA_O\u02bcBrien')).toBe(1);
    expect(firstTermIn(terms, 'Alta de Ac\u00adme Pharma')).toBe(0);
    expect(firstTermIn([], 'Acme Pharma')).toBe(-1);
  });
});

describe('validatePseudonymTerms', () => {
  it.each([
    ['too short', ['ab'], 'too_short'],
    ['too long', ['a'.repeat(201)], 'too_long'],
    ['surrounding spaces', [' Acme'], 'untrimmed'],
    ['a control character', ['Ac\u0000me'], 'control'],
    ['a line break', ['Acme\nPharma'], 'control'],
    ['a zero width space, which nobody sees', ['Acme\u200b Pharma'], 'control'],
    ['a trailing soft hyphen', ['Acme\u00ad'], 'control'],
    ['a bidirectional control', ['\u202aAcme'], 'control'],
    ['the marker pattern', ['[[TERM-001]]'], 'marker'],
    ['the marker pattern in lowercase', ['x [[term-'], 'marker'],
    ['the marker pattern with a non-breaking hyphen', ['x [[TERM‑1'], 'marker'],
    ['a duplicate ignoring case', ['Acme', 'ACME'], 'duplicate'],
    ['a term that is two characters in NFC, though three as written (decomposed)', ['A\u0301B'], 'too_short'],
    ['a duplicate in NFC only', ['Ácme', 'A\u0301cme'], 'duplicate'],
    ['more than 500', Array.from({ length: 501 }, (_, i) => `term${i}`), 'too_many'],
  ])('refuses %s', (_name, terms, code) => {
    expect(validatePseudonymTerms(terms).map((i) => i.code)).toContain(code);
  });

  it('counts what can be seen: two letters among invisible characters are too short', () => {
    expect(validatePseudonymTerms(['a\ufe0f\ufe0fb']).map((i) => i.code)).toContain('too_short');
  });

  it('gives a list stored under earlier rules its fingerprint, the one a snapshot has, and still builds nothing with it', () => {
    const list = ['Acme\u200b Pharma', 'Beta Labs'];
    expect(pseudonymTermsSha256(list)).toBe(pseudonymTermsSha256([...list].reverse()));
    expect(pseudonymTermsSha256(['Beta Labs', 'Acme'])).toBe(createPseudonymizer(['Acme', 'Beta Labs']).termsSha256);
    expect(() => createPseudonymizer(list)).toThrow(TypeError);
    // Its terms are still looked for: an audited reason may not name one.
    expect(firstTermIn(list, 'Baja de Acme Pharma')).toBe(0);
  });

  it('accepts 500 valid terms of 3 to 200 characters, counting code points', () => {
    expect(validatePseudonymTerms(Array.from({ length: 500 }, (_, i) => `term${i}`))).toEqual([]);
    expect(validatePseudonymTerms(['abc', 'a'.repeat(200), '😀😀😀'])).toEqual([]);
  });
});