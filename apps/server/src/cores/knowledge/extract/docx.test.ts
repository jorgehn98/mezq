import { describe, expect, it } from 'vitest';
import { openZip } from '../../../kernel/files.ts';
import { rels } from '../../../kernel/testing/uploads.ts';
import { paragraphStyle, wordDocx } from '../testing/documents.ts';
import { DOCX_ZIP_LIMITS, extract } from './index.ts';

// What a reader of a DOCX sees and its XML does not say as plain text: symbols, form fields,
// equations, exponents, merged cells, automatic numbers and what styles hide (KNW-D2).

const NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const run = (text: string, rPr = '') => `<w:r>${rPr && `<w:rPr>${rPr}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const p = (inner: string, pPr = '') => `<w:p>${pPr && `<w:pPr>${pPr}</w:pPr>`}${inner}</w:p>`;
const up = (text: string) => run(text, '<w:vertAlign w:val="superscript"/>');
const sym = (font: string, char: string, rPr = '') => `<w:r>${rPr && `<w:rPr>${rPr}</w:rPr>`}<w:sym w:font="${font}" w:char="${char}"/></w:r>`;

/** Each block of a document as `kind[level] text`. */
async function read(body: string, { styles, numbering, namespaces }: { styles?: string; numbering?: string; namespaces?: string } = {}): Promise<string[]> {
  const extra =
    numbering === undefined
      ? []
      : [
          { name: 'word/numbering.xml', data: `<w:numbering xmlns:w="${NS}">${numbering}</w:numbering>` },
          { name: 'word/_rels/document.xml.rels', data: rels(`<Relationship Id="rId1" Type="${OFFICE}/numbering" Target="numbering.xml"/>`) },
        ];
  const x = await extract(wordDocx({ body: `${body}<w:sectPr/>`, styles, namespaces, extra }), 'docx', 'document', (bytes) => openZip(bytes, DOCX_ZIP_LIMITS));
  return x.blocks.map((b) => `${b.kind}${b.level ?? ''} ${x.text.slice(b.start, b.end)}`);
}
/** The text of a document of one paragraph. */
const line = async (inner: string, options?: Parameters<typeof read>[1]) => (await read(p(inner), options)).join('\n').replace(/^paragraph /, '');

describe('symbols', () => {
  it('reads the characters of symbol fonts as Unicode, whatever the case and offset of their code', async () => {
    expect(await line(run('Conservar a 25 ') + sym('Symbol', 'F0B1') + run(' 2 °C; pH ') + sym('Symbol', 'f0a3') + run(' 7; ') + sym('Symbol', '00B3') + run(' 3 ') + sym('Symbol', 'F06D') + run('g'))).toBe(
      'Conservar a 25 ± 2 °C; pH ≤ 7; ≥ 3 μg',
    );
    expect(await line(sym('Wingdings', 'F0FE') + run(' Conforme ') + sym('Wingdings', 'F0A8') + run(' No conforme ') + sym('Wingdings 2', 'F052') + run(' Sí ') + sym('Wingdings 2', 'F0A3') + run(' No'))).toBe(
      '☑ Conforme ☐ No conforme ☑ Sí ☐ No',
    );
  });

  it('reads text typed in a symbol font as the signs it shows, and leaves Unicode ones and other fonts alone', async () => {
    const symbol = '<w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/>';
    expect(await line(run('5 ') + run('m', symbol) + run('g, 25 ') + run('\uf0b1', symbol) + run(' 2, pH ') + run('≤', symbol) + run(' 7 mg'))).toBe('5 μg, 25 ± 2, pH ≤ 7 mg');
    // Without its font none is known, as in a PDF: 0xD8 is ¬ in one and an arrow in another, 0xFE a brace or a ticked box.
    expect(await line(run('25 \uf0b1 2, \uf0d8 y \uf0fe Conforme'))).toBe('25 \ufffd 2, \ufffd y \ufffd Conforme');
  });

  it('marks a symbol it does not know, and leaves out one in hidden or deleted text', async () => {
    expect(await line(run('Valor ') + sym('Wingdings', 'F024') + run(' y ') + sym('Marlett', 'F061') + run(' y ') + sym('Symbol', 'zz'))).toBe('Valor \ufffd y \ufffd y \ufffd');
    // A font it does not know, whatever the code, and half a character.
    expect(await line(sym('Custom', '0031') + run(' ') + sym('Custom', 'F031') + run(' ') + sym('MS Gothic', '2612') + run(' ') + sym('Symbol', 'D800'))).toBe('\ufffd \ufffd \ufffd \ufffd');
    expect(await line(run('Valor') + sym('Symbol', 'F0B1', '<w:vanish/>') + `<w:del w:id="1" w:author="QA">${sym('Symbol', 'F0B1')}</w:del>`)).toBe('Valor');
  });
});

describe('form fields of Word', () => {
  const field = (data: string, result = '') =>
    `<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="C"/>${data}</w:ffData></w:fldChar></w:r><w:r><w:instrText> FORM </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const box = (state: string) => field(`<w:checkBox><w:sizeAuto/>${state}</w:checkBox>`);

  it('reads a checkbox by its state, else by its default', async () => {
    const states = ['<w:default w:val="0"/><w:checked/>', '<w:default w:val="1"/><w:checked w:val="0"/>', '<w:default w:val="1"/>', '<w:default w:val="0"/>', ''];
    expect(await line(states.map(box).join(run(' ')))).toBe('☒ ☐ ☒ ☐ ☐');
  });

  it('reads the option chosen in a drop-down once, written as its result or not', async () => {
    const list = (result: string) => `<w:ddList>${result}<w:listEntry w:val="Menor"/><w:listEntry w:val="Mayor"/></w:ddList>`;
    expect(await line(run('Tipo: ') + field(list('<w:result w:val="1"/>')) + run('; antes: ') + field(list('')) + run('; ahora: ') + field(list('<w:result w:val="1"/>'), run('Mayor')) + run('.'))).toBe(
      'Tipo: Mayor; antes: Menor; ahora: Mayor.',
    );
  });
});

describe('equations', () => {
  const namespaces = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
  const r = (text: string) => `<m:r><w:rPr><w:rFonts w:ascii="Cambria Math"/></w:rPr><m:t>${text}</m:t></m:r>`;
  const math = (inner: string) => line(`${run('N = ')}<m:oMath>${inner}</m:oMath>${run(' UFC/ml')}`, { namespaces });
  const superpower = (base: string, exponent: string) => `<m:sSup><m:sSupPr><m:ctrlPr/></m:sSupPr><m:e>${base}</m:e><m:sup>${r(exponent)}</m:sup></m:sSup>`;
  const power = (base: string, exponent: string) => superpower(r(base), exponent);
  const fraction = (over: string, under: string) => `<m:f><m:num>${r(over)}</m:num><m:den>${r(under)}</m:den></m:f>`;
  const index = (base: string, sub: string) => `<m:sSub><m:e>${r(base)}</m:e><m:sub>${r(sub)}</m:sub></m:sSub>`;

  it.each([
    ['a power', r('2×') + power('10', '-6'), '2×10⁻⁶'],
    ['an exponent that is not a number', power('x', 'n+1') + r('+') + power('x', 'n'), 'x^(n+1)+x^n'],
    ['a power of a power', superpower(power('10', '2'), '3'), '(10²)³'],
    ['a power of a bracket', superpower(`<m:d><m:e>${r('a+b')}</m:e></m:d>`, '2'), '(a+b)²'],
    ['a power whose base ends where the page does not say, which it only marks', power('−10', '2') + r('+') + power('a+b', '2'), '\ufffd+\ufffd'],
    ['a power beside figures', r('3') + power('10', '6') + r('5'), '3 10⁶ 5'],
    ['a fraction', fraction('10', '3'), '(10/3)'],
    ['a fraction of sums', fraction('a+b', '2'), '((a+b)/2)'],
    ['a mixed number', r('5') + fraction('1', '2'), '5 (1/2)'],
    ['a fraction before a figure and another fraction', fraction('1', '2') + r('5') + fraction('10', '2') + fraction('5', '3'), '(1/2) 5 (10/2) (5/3)'],
    ['a power of a fraction', superpower(fraction('1', '2'), '2'), '(1/2)²'],
    ['a binomial, which it only marks', `<m:f><m:fPr><m:type m:val="noBar"/></m:fPr><m:num>${r('5')}</m:num><m:den>${r('2')}</m:den></m:f>`, '\ufffd'],
    ['an index', index('C', 'max') + r('5'), 'Cmax 5'],
    ['a figure with an index, which it only marks', index('10', '2'), '\ufffd'],
    ['a function', `<m:func><m:fName>${index('log', '10')}</m:fName><m:e>${r('5')}</m:e></m:func>`, 'log10(5)'],
    ['a root with its degree, which it only marks', `${r('2')}<m:rad><m:deg>${r('3')}</m:deg><m:e>${r('8')}</m:e></m:rad>`, '2 \ufffd'],
    ['a root', `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${r('x+1')}</m:e></m:rad>`, '√(x+1)'],
    ['brackets', `<m:d><m:dPr><m:begChr m:val="["/><m:endChr m:val="]"/></m:dPr><m:e>${r('x')}</m:e></m:d>`, '[x]'],
    ['a sum, which it only marks', `${r('2+')}<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub>${r('i')}</m:sub><m:sup/><m:e>${r('x')}</m:e></m:nary>`, '2+\ufffd'],
  ])('writes %s on one line', async (_, inner, expected) => {
    expect(await math(inner)).toBe(`N = ${expected} UFC/ml`);
  });

  it('keeps an equation apart from the figures and letters of the text beside it, not from its signs', async () => {
    const half = `<m:oMath>${fraction('1', '2')}</m:oMath>`;
    expect(await line(run('Dosis 5') + half + run('mg, ') + half + run(', (') + half + run(')'), { namespaces })).toBe('Dosis 5 (1/2) mg, (1/2), ((1/2))');
  });

  it('leaves nothing of a construction deleted under revision', async () => {
    const del = (inner: string) => `<w:del w:id="1" w:author="QA">${inner}</w:del>`;
    const marked = `<m:f><m:fPr><m:ctrlPr><w:rPr/>${del('')}</m:ctrlPr></m:fPr><m:num>${del(r('1'))}</m:num><m:den>${del(r('2'))}</m:den></m:f>`;
    expect(await math(r('5') + del(fraction('1', '2')) + marked + r('6'))).toBe('N = 56 UFC/ml');
  });
});

describe('superscripts', () => {
  it('writes exponents with superscript characters, also when Word splits them or a style raises them', async () => {
    const styles = '<w:style w:type="character" w:styleId="Exp"><w:name w:val="Exp"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>';
    const body = run('Recuento: 1 × 10') + up('6') + run(' UFC/ml; 10') + up('-') + up('3') + run(' M; 25 cm') + run('2', '<w:rStyle w:val="Exp"/>') + run('; 10') + run('2', '<w:rStyle w:val="Exp"/><w:vertAlign w:val="baseline"/>');
    expect(await line(body, { styles })).toBe('Recuento: 1 × 10⁶ UFC/ml; 10⁻³ M; 25 cm²; 102');
  });

  it('puts a ^ before other raised text only when it holds a digit after a letter or a digit', async () => {
    expect(await line(run('10') + up('2n') + run(', 1') + up('er') + run(' lote, n.') + up('o') + run(' 4, (') + up('2n') + run(')'))).toBe('10^2n, 1er lote, n.o 4, (2n)');
  });

  it('leaves subscripts as they are', async () => {
    expect(await line(run('CO') + run('2', '<w:vertAlign w:val="subscript"/>'))).toBe('CO2');
  });
});

describe('tables', () => {
  const cell = (text: string, tcPr = '') => `<w:tc>${tcPr && `<w:tcPr>${tcPr}</w:tcPr>`}${p(text ? run(text) : '')}</w:tc>`;
  const row = (cells: string[], trPr = '') => `<w:tr>${trPr && `<w:trPr>${trPr}</w:trPr>`}${cells.join('')}</w:tr>`;
  const table = (...rows: string[]) => `<w:tbl>${rows.join('')}</w:tbl>`;

  it('keeps every value in its column after merged cells and skipped columns', async () => {
    const span = (n: number) => `<w:gridSpan w:val="${n}"/>`;
    expect(
      await read(
        table(
          row([cell('Lote'), cell('Límites', span(2)), cell('Final')]),
          row([cell('L1', span(3)), cell('9')]),
          row([cell('8'), cell('7')], '<w:gridBefore w:val="2"/>'),
        ),
      ),
    ).toEqual(['row Lote | Límites | | Final', 'row L1 | | | 9', 'row | | 8 | 7']);
  });

  it('takes the current span, not the one a tracked change replaced, and no more columns than Word has', async () => {
    const changed = '<w:tcPrChange w:id="1" w:author="QA"><w:tcPr><w:gridSpan w:val="3"/></w:tcPr></w:tcPrChange>';
    expect(await read(table(row([cell('L1', changed), cell('9')])))).toEqual(['row L1 | 9']);
    const [huge] = await read(table(row([cell('L1', '<w:gridSpan w:val="900000000"/>'), cell('9')])));
    expect(huge?.split('|')).toHaveLength(64);
  });
});

describe('tracked formatting', () => {
  it('reads a paragraph and a style with their current properties, not those a change replaced', async () => {
    const was = (old: string) => `<w:pPrChange w:id="1" w:author="QA"><w:pPr>${old}</w:pPr></w:pPrChange>`;
    const styles =
      paragraphStyle('Heading1', 'heading 1') +
      paragraphStyle('Heading2', 'heading 2') +
      `<w:style w:type="paragraph" w:styleId="Nota"><w:name w:val="Nota"/><w:pPr>${was('<w:outlineLvl w:val="0"/>')}</w:pPr></w:style>`;
    const body =
      p(run('Ya es texto'), was('<w:pStyle w:val="Heading1"/>')) +
      p(run('Ya es título'), `<w:pStyle w:val="Heading1"/>${was('<w:pStyle w:val="Heading2"/>')}`) +
      p(run('Era un nivel'), was('<w:outlineLvl w:val="0"/>')) +
      p(run('Nota'), '<w:pStyle w:val="Nota"/>');
    expect(await read(body, { styles })).toEqual(['paragraph Ya es texto', 'heading1 Ya es título', 'paragraph Era un nivel', 'paragraph Nota']);
  });
});

describe('text hidden by a style', () => {
  const style = (type: string, id: string, rPr: string, basedOn = '') => `<w:style w:type="${type}" w:styleId="${id}"><w:name w:val="${id}"/>${basedOn && `<w:basedOn w:val="${basedOn}"/>`}<w:rPr>${rPr}</w:rPr></w:style>`;
  const styles =
    style('character', 'Oculto', '<w:vanish/>') +
    style('character', 'Heredado', '', 'Oculto') +
    style('character', 'Cambiado', '<w:rPrChange w:id="1" w:author="QA"><w:rPr><w:vanish/></w:rPr></w:rPrChange>') +
    style('paragraph', 'Instrucciones', '<w:vanish/>');
  const styled = (text: string, id: string, rPr = '') => run(text, `<w:rStyle w:val="${id}"/>${rPr}`);

  it('leaves it out, inherited or not, unless the run shows it', async () => {
    expect(await line(run('Visible') + styled(' oculto', 'Oculto') + styled(' heredado', 'Heredado') + styled(' mostrado', 'Oculto', '<w:vanish w:val="0"/>') + styled(' cambiado', 'Cambiado'), { styles })).toBe('Visible mostrado cambiado');
  });

  it('combines the paragraph’s style and the run’s as Word does: both hiding show the text', async () => {
    expect(await read(p(run('Oculto') + styled('Visible', 'Oculto'), '<w:pStyle w:val="Instrucciones"/>'), { styles })).toEqual(['paragraph Visible']);
  });
});

describe('hostile sizes', () => {
  // Quadratic, each of these took tens of seconds or hundreds of megabytes.
  it('reads a paragraph of many exponents and a long chain of styles in time and memory linear in them', async () => {
    const chain = Array.from({ length: 5_000 }, (_, i) => `<w:style w:type="character" w:styleId="S${i}"><w:name w:val="S${i}"/>${i ? `<w:basedOn w:val="S${i - 1}"/>` : ''}${i ? '' : '<w:rPr><w:vertAlign w:val="superscript"/></w:rPr>'}</w:style>`).join('');
    const body = Array.from({ length: 5_000 }, (_, i) => run('x') + run('2n', `<w:rStyle w:val="S${i}"/>`)).join('') + (run('lorem ipsum ') + up('2n')).repeat(60_000);
    const started = performance.now();
    const text = await line(body, { styles: chain });
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(text.startsWith('x^2nx^2n')).toBe(true);
    expect(text.length).toBe(5_000 * 4 + 60_000 * 14);
  }, 60_000);
});

describe('automatic numbering', () => {
  const level = (n: number, format: string, text: string, extra = '', start = 1) => `<w:lvl w:ilvl="${n}"><w:start w:val="${start}"/><w:numFmt w:val="${format}"/>${extra}<w:lvlText w:val="${text}"/></w:lvl>`;
  const abstract = (id: number, ...levels: string[]) => `<w:abstractNum w:abstractNumId="${id}">${levels.join('')}</w:abstractNum>`;
  const list = (id: number, of: number, overrides = '') => `<w:num w:numId="${id}"><w:abstractNumId w:val="${of}"/>${overrides}</w:num>`;
  const restart = (n: number, start: number) => `<w:lvlOverride w:ilvl="${n}"><w:startOverride w:val="${start}"/></w:lvlOverride>`;
  const numPr = (id: number, n = 0) => `<w:numPr><w:ilvl w:val="${n}"/><w:numId w:val="${id}"/></w:numPr>`;
  const outline = abstract(0, level(0, 'decimal', '%1.'), level(1, 'decimal', '%1.%2'), level(2, 'lowerLetter', '%3)'), level(3, 'lowerRoman', '(%4)'));
  /** The labels of paragraphs given as [list, level]; `·` for none. */
  const labels = async (numbering: string, items: [number, number][]) =>
    (await read(items.map(([id, n]) => p(run('x'), numPr(id, n))).join(''), { numbering })).map((b) => b.replace('paragraph ', '').replace(/ ?x$/, '') || '·');

  // The expected labels are those LibreOffice 26.2 shows for the same documents.
  it('counts levels, letters and roman numbers, restarting each level under the one above', async () => {
    expect(await labels(outline + list(1, 0), [[1, 0], [1, 1], [1, 1], [1, 2], [1, 2], [1, 3], [1, 3], [1, 1], [1, 2], [1, 0], [1, 1]])).toEqual(['1.', '1.1', '1.2', 'a)', 'b)', '(i)', '(ii)', '1.3', 'a)', '2.', '2.1']);
  });

  it('goes on across lists of one definition, and starts again where a list says so', async () => {
    const lists = outline + list(1, 0) + list(2, 0) + list(3, 0, restart(0, 1)) + list(4, 0, restart(0, 5));
    expect(await labels(lists, [[1, 0], [1, 0], [2, 0], [3, 0], [3, 0], [3, 1], [1, 0], [4, 0], [4, 0]])).toEqual(['1.', '2.', '3.', '1.', '2.', '2.1', '3.', '5.', '6.']);
  });

  it('reads the start, the padding, the legal form, a level redefined by the list and one that never restarts', async () => {
    expect(await labels(abstract(0, level(0, 'decimalZero', '%1.', '', 3)) + list(1, 0), [[1, 0], [1, 0]])).toEqual(['03.', '04.']);
    expect(await labels(abstract(0, level(0, 'upperRoman', '%1.'), level(1, 'decimal', '%1.%2', '<w:isLgl/>')) + list(1, 0), [[1, 0], [1, 1], [1, 0], [1, 1]])).toEqual(['I.', '1.1', 'II.', '2.1']);
    expect(await labels(outline + list(1, 0) + list(2, 0, `<w:lvlOverride w:ilvl="0">${level(0, 'upperLetter', '%1.')}</w:lvlOverride>`), [[1, 0], [1, 0], [2, 0]])).toEqual(['1.', '2.', 'C.']);
    // w:lvlRestart 0, by the specification (LibreOffice does not implement it).
    expect(await labels(abstract(0, level(0, 'decimal', '%1.'), level(1, 'decimal', 'Art. %2', '<w:lvlRestart w:val="0"/>')) + list(1, 0), [[1, 0], [1, 1], [1, 0], [1, 1]])).toEqual(['1.', 'Art. 1', '2.', 'Art. 2']);
  });

  it('leaves out the labels with a level that was skipped, until one above goes on, and no others', async () => {
    const legal = abstract(0, level(0, 'decimal', '%1'), level(1, 'decimal', '%1.%2'), level(2, 'decimal', '%1.%2.%3'));
    const lists = legal + list(1, 0) + list(2, 0, restart(0, 1));
    // After 1 and x.x.1, LibreOffice numbers the next second level 1.2 and others 1.1.
    expect(await labels(lists, [[1, 0], [1, 2], [1, 2], [1, 1], [1, 1], [1, 0], [1, 1], [1, 2]])).toEqual(['1', '·', '·', '·', '·', '2', '2.1', '2.1.1']);
    // A label that does not show the skipped level is certain.
    expect(await labels(outline + list(1, 0), [[1, 0], [1, 2], [1, 2], [1, 0]])).toEqual(['1.', 'a)', 'b)', '2.']);
    // The top level has none above: only a list that starts it again settles it.
    expect(await labels(lists, [[1, 1], [1, 0], [1, 1], [2, 0], [2, 1], [1, 0]])).toEqual(['·', '·', '·', '1', '1.1', '2']);
  });

  it('after a paragraph that may not count, leaves out its level and those below it until one above goes on', async () => {
    const numbering = outline + list(1, 0) + list(2, 0, restart(1, 1));
    // The third one's mark is hidden: Word may not count it.
    const withDoubt = async (items: [number, number][]) => (await read(items.map(([id, n], i) => p(run('x'), numPr(id, n) + (i === 2 ? '<w:rPr><w:vanish/></w:rPr>' : ''))).join(''), { numbering })).map((b) => b.replace('paragraph ', '').replace(/ ?x$/, '') || '·');
    expect(await withDoubt([[1, 0], [1, 1], [1, 1], [1, 1], [1, 2], [1, 0], [1, 1], [1, 2]])).toEqual(['1.', '1.1', '·', '·', '·', '2.', '2.1', 'a)']);
    expect(await withDoubt([[1, 0], [1, 1], [1, 0], [1, 0], [1, 1], [1, 2]])).toEqual(['1.', '1.1', '·', '·', '·', '·']);
    // A list that starts that level again settles it.
    expect(await withDoubt([[1, 0], [1, 1], [1, 1], [1, 1], [2, 1], [2, 2]])).toEqual(['1.', '1.1', '·', '·', '1.1', 'a)']);
    // A format not read here: its level and below, not above.
    const odd = abstract(0, level(0, 'decimal', '%1.'), level(1, 'ordinalText', '%2'), level(2, 'lowerLetter', '%3)')) + list(1, 0);
    expect(await labels(odd, [[1, 0], [1, 1], [1, 2], [1, 0]])).toEqual(['1.', '·', '·', '2.']);
  });

  it('gives no label for a format it does not read, a bullet or a letter it is not sure of', async () => {
    // Formats not read, bullets, and letters after «n», which may be «ñ» or «o».
    expect(await labels(abstract(0, level(0, 'ordinalText', '%1')) + list(1, 0), [[1, 0]])).toEqual(['·']);
    expect(await labels(abstract(0, level(0, 'bullet', '\uf0b7')) + list(1, 0), [[1, 0]])).toEqual(['·']);
    expect((await labels(abstract(0, level(0, 'lowerLetter', '%1)')) + list(1, 0), Array.from({ length: 15 }, () => [1, 0]))).slice(-2)).toEqual(['n)', '·']);
    expect(await labels(outline + list(1, 7), [[1, 0], [2, 0]])).toEqual(['·', '·']);
  });

  it('numbers headings through their styles, in cells too, and not where the paragraph takes itself out', async () => {
    const styled = (id: string, name: string, n: number, extra = '') =>
      `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:pPr><w:numPr>${extra}<w:numId w:val="1"/></w:numPr><w:outlineLvl w:val="${n}"/></w:pPr></w:style>`;
    // Heading2 is tied to its level only by the list (w:pStyle), Heading3 also by its own w:ilvl; Anexo inherits.
    const styles = styled('Heading1', 'heading 1', 0) + styled('Heading2', 'heading 2', 1) + styled('Heading3', 'heading 3', 2, '<w:ilvl w:val="2"/>') + paragraphStyle('Anexo', 'Anexo', { basedOn: 'Heading2' });
    const tied = (id: string) => `<w:pStyle w:val="${id}"/>`;
    const numbering = abstract(0, level(0, 'decimal', '%1', tied('Heading1')), level(1, 'decimal', '%1.%2', tied('Heading2')), level(2, 'decimal', '%1.%2.%3', tied('Heading3'))) + list(1, 0);
    const heading = (text: string, id: string, extra = '') => p(run(text), `<w:pStyle w:val="${id}"/>${extra}`);
    const body =
      heading('Objeto', 'Heading1') +
      heading('Detalle', 'Heading2') +
      heading('Anexo', 'Anexo') +
      heading('Más', 'Heading3') +
      heading('Sin número', 'Heading2', numPr(0)) +
      heading('', 'Heading2') +
      `<w:tbl><w:tr><w:tc>${heading('Celda', 'Heading2')}</w:tc><w:tc>${p(run('x'))}</w:tc></w:tr></w:tbl>`;
    // The empty heading counts, as the page shows it, but gives no block.
    expect(await read(body, { styles, numbering })).toEqual(['heading1 1 Objeto', 'heading2 1.1 Detalle', 'heading2 1.2 Anexo', 'heading3 1.2.1 Más', 'heading2 Sin número', 'row 1.4 Celda | x']);
  });

  it('counts the text as accepted: a deleted paragraph does not count, one half deleted leaves the next in doubt', async () => {
    const deletedMark = '<w:rPr><w:del w:id="1" w:author="QA"/></w:rPr>';
    const gone = '<w:del w:id="2" w:author="QA"><w:r><w:delText>fuera</w:delText></w:r></w:del>';
    const numbering = outline + list(1, 0);
    expect(await read(p(run('Uno'), numPr(1)) + p(gone, numPr(1) + deletedMark) + p(run('Dos'), numPr(1)), { numbering })).toEqual(['paragraph 1. Uno', 'paragraph 2. Dos']);
    expect(await read(p(run('Uno'), numPr(1)) + p(run('Medio'), numPr(1) + deletedMark) + p(run('Tres'), numPr(1)), { numbering })).toEqual(['paragraph 1. Uno', 'paragraph Medio', 'paragraph Tres']);
    // Nor does it know whether Word counts an empty paragraph in a cell merged with the one above, one that ends a section or a text box.
    const cell = (inner: string, tcPr = '') => `<w:tc>${tcPr && `<w:tcPr>${tcPr}</w:tcPr>`}${inner}</w:tc>`;
    const table = (merge: string) => `<w:tbl><w:tr>${cell(p(run('Uno'), numPr(1)), '<w:vMerge w:val="restart"/>')}</w:tr><w:tr>${cell(p('', numPr(1)), merge)}</w:tr><w:tr>${cell(p(run('Dos'), numPr(1)))}</w:tr></w:tbl>`;
    expect(await read(table('<w:vMerge/>'), { numbering })).toEqual(['row 1. Uno', 'row Dos']);
    expect(await read(table(''), { numbering })).toEqual(['row 1. Uno', 'row 3. Dos']);
    expect(await read(p(run('Uno'), numPr(1)) + p('', `${numPr(1)}<w:sectPr/>`) + p(run('Dos'), numPr(1)), { numbering })).toEqual(['paragraph 1. Uno', 'paragraph Dos']);
    // The numbering a tracked change replaced does not count.
    expect(await read(p(run('Uno'), `<w:pPrChange w:id="1" w:author="QA"><w:pPr>${numPr(1)}</w:pPr></w:pPrChange>`), { numbering })).toEqual(['paragraph Uno']);
  });
});