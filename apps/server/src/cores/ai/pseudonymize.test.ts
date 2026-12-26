import { describe, expect, it } from 'vitest';
import { createPseudonymizer, firstTermIn, PSEUDONYM_SCHEME_VERSION, pseudonymTermsSha256, validatePseudonymTerms } from './pseudonymize.ts';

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
    // The span takes the marks of its last letter with it.
    expect(p.forward('Garcia, Garcí\u200ba\u0327.')).toBe('[[TERM-001]], [[TERM-001]].');
  });

  it.each([
    ['marks', '\u0301\u200b'],
    ['marks of alternating classes, which NFC sorts in quadratic time', '\u0301\u0323'],
    ['characters that fold to several', '\ufdfa\u3300'],
    ['spaces and underscores', ' _\n'],
    ['prefixes of a marker', '[[TERM-'],
    ['hyphens and spaces', ' - '],
  ])('takes a long run of %s in linear time', (_name, run) => {
    const p = createPseudonymizer(['García']);
    const started = performance.now();
    expect(p.forward(`e${run.repeat(200_000)} García`).endsWith(' [[TERM-001]]')).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('takes no invisible character, emoji or note mark beside a term for a letter of its word', () => {
    const terms = ['Acme Pharma', 'García López', 'Beta™\ufe0f', 'Gamma\ufe0f'];
    const p = createPseudonymizer(terms);
    for (const name of ['Acme Pharma', 'García López', 'Beta™\ufe0f', 'Beta™', 'Gamma', 'Gamma\ufe0f']) {
      const index = terms.findIndex((t) => t.startsWith(name.replace('\ufe0f', '')));
      for (const edge of ['⚠️', '✔️', '1️⃣', '👨‍👩‍👧', '🏴\u{e0067}\u{e007f}', '\ufe0f', '\u034f', '\u{e0101}', '\u200b', '\u3164', '™\u0308', '¹', '①']) {
        for (const text of [`${edge}${name} avisó`, `avisó ${name}${edge}`, `${edge}${name}${edge}`]) {
          expect(p.forward(text), JSON.stringify(text)).toMatch(/\[\[TERM-00\d\]\]/);
          expect(firstTermIn(terms, text), JSON.stringify(text)).toBe(index);
        }
      }
    }
    // A selector after a term does not open it to longer words.
    expect(p.forward('Gammagrafía, SuperGamma, Acme Pharmacia')).toBe('Gammagrafía, SuperGamma, Acme Pharmacia');
  });

  /** What two reviews found left in clear, and what must be left alone. */
  const TABLE: [term: string, text: string, sent: string][] = [
    ['PF210-26-117', 'Lote nºPF210-26-117 retenido', 'Lote nº[[TERM-001]] retenido'],
    ['PF210-26-117', 'Lote N.ºPF210-26-117', 'Lote N.º[[TERM-001]]'],
    ['PF210-26-117', 'Lote №PF210-26-117', 'Lote №[[TERM-001]]'],
    ['García', 'DªGarcía firmó', 'Dª[[TERM-001]] firmó'],
    ['Acme Pharma', 'Acme Pharmaª y Acme Pharmaᵃ', '[[TERM-001]]ª y [[TERM-001]]ᵃ'],
    ['Alfizan', 'Proveedor Alﬁzan', 'Proveedor [[TERM-001]]'],
    ['Merofi', 'planta de Meroﬁ.', 'planta de [[TERM-001]].'],
    ['Griffith', 'Dr. Griﬃth', 'Dr. [[TERM-001]]'],
    ['Acme Pharma', 'ＡＣＭＥ Ｐｈａｒｍａ', '[[TERM-001]]'],
    ['PF210-26-117', 'PF２１０-26-117', '[[TERM-001]]'],
    ['Acme', '𝐀𝐜𝐦𝐞 y ＡＣＭＥ', '[[TERM-001]] y [[TERM-001]]'],
    ['García', 'GARCIA, Garcia y García\u0332.', '[[TERM-001]], [[TERM-001]] y [[TERM-001]].'],
    ['García', 'G\u0332a\u0332rcía', '[[TERM-001]]'],
    ['García López', 'Informe_García_López.pdf', 'Informe_[[TERM-001]].pdf'],
    ['García López', 'Informe＿García＿López', 'Informe＿[[TERM-001]]'],
    ['PF210-26-117', 'PF210 - 26 - 117', '[[TERM-001]]'],
    ['PF210-26-117', 'PF210-\n26-117', '[[TERM-001]]'],
    ['Işık', 'IŞIK, Işık e ışık', '[[TERM-001]], [[TERM-001]] e [[TERM-001]]'],
    ['İstanbul', 'istanbul, ISTANBUL', '[[TERM-001]], [[TERM-001]]'],
    ['Straße', 'STRASSE, STRAẞE', '[[TERM-001]], [[TERM-001]]'],
    ['Lab "Norte"', 'Lab ‹Norte›, Lab ＂Norte＂, Lab ‟Norte″', '[[TERM-001]], [[TERM-001]], [[TERM-001]]'],
    ["O'Brien", 'OʻBrien, O‚Brien', '[[TERM-001]], [[TERM-001]]'],
    ['García', 'García\u0001 firmó', '[[TERM-001]]\u0001 firmó'],
    ['Peña', 'PEN\u0303A, peña, pena, PENA', '[[TERM-001]], [[TERM-001]], pena, PENA'],
    // Left alone: a letter or digit that goes on, and look-alikes of another script (EVL-D7).
    ['Acme', 'Acmetech, Acme２, ＸAcme, ﬁAcme, 由Acme', 'Acmetech, Acme２, ＸAcme, ﬁAcme, 由Acme'],
    ['Merof', 'Meroﬁ', 'Meroﬁ'],
    ['Acme', '\u0410cme', '\u0410cme'],
  ];
  it.each(TABLE)('sends «%s» in %j as a marker, whole characters only', (term, text, sent) => {
    expect(createPseudonymizer([term]).forward(text)).toBe(sent);
    expect(firstTermIn(['Otro', term], text)).toBe(sent === text ? -1 : 1);
  });

  it('leaves no term in clear and touches nothing else, against texts whose answer is known by how they are made', () => {
    // The reference is the construction: how each character may be written, and what each neighbour is,
    // are listed here by hand. Nothing of the folding or its boundaries is used.
    const terms = ['María García-López', "O'Brien & Hijos", 'Muñoz Peña', 'PF210-26-117', 'Ångström Việt', 'Zürich', 'Griffith Straße', 'Merofi', 'Lab "Norte"', 'Işık'];
    const p = createPseudonymizer(terms);
    const ordered = [...terms].sort((a, b) => [...b].length - [...a].length || (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
    let seed = 20261223;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const pick = (s: readonly string[]) => s[random(s.length)] as string;
    const invisible = ['\u00ad', '\u200b', '\u200c', '\u200d', '\u2060', '\u200e', '\u202a', '\u202c', '\ufeff', '\u061c', '\u{e0041}', '\ufe0f', '\u034f', '\u{e0101}'];
    const quotes = [...'\'"`´‘’‚‛“”„‟«»‹›′″ʻʼ＇＂'];
    const dashes = [...'-‐‑‒–—―−﹣－⁃'];
    const DIGITS = '⁰¹²³⁴⁵⁶⁷⁸⁹';
    const at = (c: string, first: string, to: number) => String.fromCodePoint(to + (c.codePointAt(0) as number) - (first.codePointAt(0) as number));
    /** One way of writing a character of a term; `edge`, one that a neighbour letter still touches. */
    const write = (c: string, edge: boolean): string => {
      if (c === ' ') return pick([' ', '\n', '\u00a0', '  ', '_', ' _', '\u3000']);
      if (c === '-') return pick(['', ' ', '\n']) + pick(dashes) + pick(['', ' ', '\n', '\u200b ']);
      if (c === "'" || c === '"') return pick(quotes);
      if (c === '&') return pick(['&', '＆', '﹠']);
      if (c === 'ß') return pick(['ß', 'ẞ', 'ss', 'SS', 'ſs']);
      if ('iıİI'.includes(c)) return pick(['i', 'ı', 'İ', 'I', 'I\u0307', 'ｉ', '𝐢']);
      if (/\d/.test(c)) return pick([c, at(c, '0', 0xff10), at(c, '0', 0x1d7ce), at(c, '0', 0x1d7f6), ...(edge ? [] : [DIGITS[Number(c)] as string])]);
      const [letter = '', ...marks] = c.normalize('NFD');
      const tilde = marks.includes('\u0303');
      const cased = random(2) === 0 ? letter.toUpperCase() : letter.toLowerCase();
      const upper = cased !== cased.toLowerCase();
      const form = pick([cased, cased, at(cased, upper ? 'A' : 'a', upper ? 0xff21 : 0xff41), at(cased, upper ? 'A' : 'a', upper ? 0x1d400 : 0x1d41a)]);
      if (tilde) return pick([cased + '\u0303', (cased + '\u0303').normalize('NFC'), `${form}${pick(invisible)}\u0303`, `${cased}\u0323\u0303`]);
      const written = pick(['', marks.join(''), marks.join(''), marks.map((m) => pick(invisible) + m).join(''), '\u0332', '\u0301\u0327']);
      return random(2) === 0 ? (form + written).normalize('NFC') : form + written;
    };
    const writeTerm = (term: string, plainEdges: boolean): string => {
      // Ligatures first: their letters are written as one character.
      const parts = Array.from(term.matchAll(/ffi|fi|[^]/gu), (m) => m[0]);
      return parts
        .map((c, k) => (k > 0 && random(5) === 0 ? pick(invisible) : '') + (c === 'ffi' ? pick(['ﬃ', 'ffi', 'fﬁ', 'ﬀi']) : c === 'fi' ? pick(['ﬁ', 'fi', 'FI']) : write(c, plainEdges && (k === 0 || k === parts.length - 1))))
        .join('');
    };
    // What may touch a term and leave it a name; after it no mark, which would be one of its last letter.
    const free = ['', ' ', '(', ',', '/', '_', '™', '¹', 'nº', 'Dª', '№', 'ᵃ', '①', 'Ⓐ', '⚠️', '✔️', '1️⃣', '👨‍👩‍👧', '👍🏽', '«', '’', '\u0001', '\ufffd', ...invisible];
    const freeBefore = [...free, 'x\u0332', '7\u0301'];
    const freeAfter = free.filter((f) => !/^[nD]/.test(f));
    // What goes on with it: it is another word.
    const joined = ['x', 'É', '7', '７', '各', 'Ａ', 'ﬁ', '𝐀', 'Ⅳ', 'я'];
    for (let i = 0; i < 30_000; i++) {
      const term = pick(terms);
      const cut = random(4) === 0;
      const side = random(2);
      const [left, right] = [cut && side === 0 ? pick(joined) : pick(freeBefore), cut && side === 1 ? pick(joined) : pick(freeAfter)];
      // A term that ends in a quote has an edge no letter goes on with.
      const kept = cut && !(side === 1 && term.endsWith('"'));
      const written = writeTerm(term, cut);
      const text = `§ ${left}${written}${right} §`;
      const expected = kept ? text : `§ ${left}[[TERM-${String(ordered.indexOf(term) + 1).padStart(3, '0')}]]${right} §`;
      if (p.forward(text) !== expected || firstTermIn(terms, text) !== (kept ? -1 : terms.indexOf(term))) {
        expect.fail(`${term} in ${JSON.stringify(text)} gave ${JSON.stringify(p.forward(text))}, not ${JSON.stringify(expected)}`);
      }
    }
    // One letter less, another letter or another ñ is another name.
    for (const term of terms) for (const near of [term.slice(0, -1), `${term.slice(0, -2)}ж${term.slice(-1)}`, term.replace(/ñ/g, 'n')]) if (near !== term) expect(p.forward(`§ ${near} §`)).toBe(`§ ${near} §`);
  }, 30_000); // 30,000 texts: 3 to 4 s on an idle machine, over vitest's 5 s on a busy one.

  it('protects a term written inside a literal marker, and still gives the text back exactly', () => {
    const p = createPseudonymizer(['TERM-210']);
    const { sent, back } = roundTrip(p, 'ver [[TERM-210]] y [[TERM-001]]');
    expect(sent).toBe('ver [[[[TERM-001]]]] y [[TERM-ESC-001]]');
    expect(back).toBe('ver [[TERM-210]] y [[TERM-001]]');
  });

  it('ignores case in every alphabet', () => {
    expect(createPseudonymizer(['ΟΔΥΣΣΕΥΣ']).forward('οδυσσευς y Ὀδυσσεύς')).toBe('[[TERM-001]] y [[TERM-001]]');
    expect(createPseudonymizer(['𐐀𐐁𐐂']).forward('x 𐐨𐐩𐐪 y')).toBe('x [[TERM-001]] y');
  });

  it('escapes whatever citation verification would take for a marker, and gets it back exactly', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    for (const prefix of ['［［TERM-', '[[ＴＥＲＭ-', '[[TÉRM-', '[[TE\u200bRM-', '[\u00ad[term－', '[[TERM -', '[[TERM-\u0301']) {
      const { sent, back, restorer } = roundTrip(p, `ver ${prefix}001]] de Acme Pharma`);
      expect(sent).toBe(`ver ${prefix}ESC-001]] de [[TERM-001]]`);
      expect(back).toBe(`ver ${prefix}001]] de Acme Pharma`);
      expect(restorer.unknownMarkers()).toBe(0);
    }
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

  it('gives back exactly a literal marker cut between consecutive texts, wherever it is cut', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const text = 'ver [[TERM-001]] de Acme';
    for (let cut = 1; cut < text.length; cut++) {
      const parts = [text.slice(0, cut), text.slice(cut)];
      const sent = p.forwardSequence(parts);
      const restorer = p.restorer(sent);
      expect(sent.map((s) => restorer.reverse(s)), String(cut)).toEqual(parts);
    }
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

  it('refuses a term with nothing to look for', () => {
    expect(validatePseudonymTerms(['___']).map((i) => i.code)).toContain('too_short');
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