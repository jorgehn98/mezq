import { describe, expect, it } from 'vitest';
import { chunk } from '../chunk.ts';
import { textPdf, type PdfPage } from '../testing/documents.ts';
import { extract } from './index.ts';

// What a reader of a PDF sees and its text layer does not say in order: exponents, filled form
// fields, words cut at the end of a line, and which lines are headings (KNW-D2).

const read = (pages: (string[] | PdfPage)[], options?: Parameters<typeof textPdf>[1]) => extract(textPdf(pages, options), 'pdf', 'document');
const text = async (...args: Parameters<typeof read>) => (await read(...args)).text;

describe('exponents', () => {
  /** A line at y = 700 in runs of [text, size, rise], drawn one after the other. */
  const runs = (...parts: [string, number?, number?][]) => ({ lines: [], content: `BT 72 700 Td ${parts.map(([t, size = 11, rise = 0]) => `/F1 ${size} Tf ${rise} Ts (${t.replace(/[()]/g, '\\$&')}) Tj`).join(' ')} ET\n` });

  /** A page for each size and rise of a figure in a line of 11 points; at its size, less than a quarter of it up, pdf.js gives one piece of text. */
  const raises = (page: (size: number, rise: number) => PdfPage) => Array.from({ length: 16 * 29 }, (_, i) => page(3 + (i % 16) / 2, 1.2 + 0.35 * Math.floor(i / 16)));

  it.each([
    ['LibreOffice', 6.4, 4.55],
    ['Word', 7, 3.67],
    ['TeX', 7.7, 3.2],
    ['a large rise', 7, 5],
  ])('keeps an exponent on its line and marks it, as drawn by %s', async (_, size, rise) => {
    const x = await read([runs(['Recuento: 1 \xd7 10'], ['6', size, rise], [' UFC/ml; 10'], ['-3', size, rise], [' M en el lote'])]);
    expect(x.blocks.map((b) => [b.kind, x.text.slice(b.start, b.end)])).toEqual([['paragraph', 'Recuento: 1 × 10⁶ UFC/ml; 10⁻³ M en el lote']]);
  });

  it.each([
    ['a small rise', 7, 2],
    ['just under an exponent’s, more than half its size', 5, 2.6],
    ['just under an exponent’s', 7, 2.7],
    ['letters almost as large', 10, 4],
  ])('marks a raised digit it cannot tell from its line, never 106 nor 10⁶: %s', async (_, size, rise) => {
    expect(await text([runs(['Recuento: 1 x 10'], ['6', size, rise], [' UFC/ml'])])).toBe('Recuento: 1 x 10\ufffd UFC/ml');
  });

  it('never leaves a raised figure against its base as an ordinary one, whatever its size and rise', async () => {
    expect(await text(raises((size, rise) => runs(['Limite 10'], ['6', size, rise], [' UFC'])))).not.toContain('106');
  });

  it('never reads a raised figure and the one after it as one figure', async () => {
    expect(await text([runs(['1', 7, 3.67], ['25 mg'])])).toBe('¹25 mg');
    expect(await text([runs(['1', 7, 2], ['25 mg'])])).toBe('\ufffd25 mg');
    expect(await text([runs(['Limite '], ['1', 10, 4], ['25 mg'])])).toBe('Limite \ufffd25 mg');
    // A lowered one, or one level with the next, is not raised.
    expect(await text([runs(['CO'], ['2', 7, -2], ['25 mg'])])).toBe('CO225 mg');
    expect(await text([runs(['1', 9], ['25 mg'])])).toBe('125 mg');
    for (const before of ['', 'Limite ', 'Lotes 3,']) expect(await text(raises((size, rise) => runs([before], ['1', size, rise], ['25 mg'])))).not.toContain('125 mg');
  });

  it.each([-2, -1, -0.6, -0.3, 0, 0.3, 1, 2])('reads the exponent of a scanned line slanted %s degrees', async (degrees) => {
    const [cos, sin] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
    // The width of the text in Helvetica at 11 points.
    const [words, width] = ['El recuento de aerobios totales del lote 1234 fue de 10', 266.62];
    const at = (t: string, size: number, x: number, rise: number) => `${cos} ${sin} ${-sin} ${cos} ${72 + x * cos - rise * sin} ${700 + x * sin + rise * cos} Tm /F1 ${size} Tf (${t}) Tj `;
    expect((await text([{ lines: [], content: `BT ${at(words, 11, 0, 0)}${at('6', 7, width, 3.67)}${at('UFC', 11, width + 7, 0)}ET\n` }])).replace(/ (?=⁶)/, '')).toBe(`${words}⁶ UFC`);
  });

  it('keeps apart the text of two columns drawn from right to left', async () => {
    const at = (t: string, x: number) => `BT /F1 11 Tf ${x} 700 Td (${t}) Tj ET\n`;
    expect(await text([{ lines: [], content: at('500', 320) + at('12 mg', 72) }])).toBe('500 12 mg');
  });

  it('reads the line beside a drop capital as text, not as its exponent', async () => {
    const at = (t: string, x: number, y: number, size: number) => `BT /F1 ${size} Tf ${x} ${y} Td (${t}) Tj ET\n`;
    expect(await text([{ lines: [], content: at('E', 72, 720, 34) + at('l lote 12 se rechaza', 95, 735, 11) }])).toBe('E l lote 12 se rechaza');
    // One of two lines, its letters as large as an exponent's.
    expect(await text([{ lines: [], content: at('E', 72, 720, 22) + at('l lote 12 se rechaza', 87, 728, 11) }])).toBe('E l lote 12 se rechaza');
  });

  it('keeps indexes, ordinals and a small word on the baseline as they are', async () => {
    expect(await text([runs(['H'], ['2', 7, -2], ['O, 1'], ['er', 7, 4], [' lote, 25 '], ['MG', 8])])).toBe('H2O, 1er lote, 25 MG');
  });

  it('reads the raised mark that opens a note as one, on the line of its note', async () => {
    expect(await text([runs(['1', 7, 4], [' Media de tres lecturas.'])])).toBe('¹ Media de tres lecturas.');
  });

  it('does not take for an exponent small text set apart from the line, above it or below it', async () => {
    const at = (t: string, x: number, y: number, size: number) => `BT /F1 ${size} Tf ${x} ${y} Td (${t}) Tj ET\n`;
    // Two cells of a row, the second in smaller letters and higher; then a small line under a large one.
    expect(await text([{ lines: [], content: at('Lote 10', 72, 700, 11) + at('6', 200, 703, 7) }])).toBe('Lote 10 6');
    expect(await text([{ lines: [], content: at('Lote 10', 72, 700, 11) + at('6 unidades', 72, 692, 7) }])).toBe('Lote 10 6 unidades');
  });
});

describe('form fields and notes', () => {
  const page = (lines: string[], annotations: string[], content = ''): PdfPage => ({ lines, content, extra: `/Annots [${annotations.map((a) => (/^\d/.test(a) ? a : `<< /Type /Annot ${a} >>`)).join(' ')}] ` });
  // textPdf draws its lines at x = 72 and y = 740, 724, 708…
  const widget = (rect: string, rest: string) => `/Subtype /Widget /F 4 /Rect [${rect}] ${rest}`;
  const typed = (rect: string, value: string, rest = '') => widget(rect, `/FT /Tx /T (t${rect}) /V (${value}) ${rest}`);
  const at = (t: string, x: number, y: number, size = 11) => `BT /F1 ${size} Tf ${x} ${y} Td (${t}) Tj ET\n`;
  const form = { catalogExtra: '/AcroForm << /NeedAppearances true /Fields [] >> ' };
  const plain = { catalogExtra: '/AcroForm << /Fields [] >> ' };
  const drawing = (ops: string) => ({ body: `<< /Type /XObject /Subtype /Form /BBox [0 0 160 14] /Resources << /Font << /Helv 3 0 R >> >> /Length ${ops.length} >>`, stream: Buffer.from(ops, 'latin1') });
  const paragraphs = async (...args: Parameters<typeof read>) => {
    const x = await read(...args);
    return x.blocks.map((b) => `${b.kind === 'heading' ? '# ' : ''}${x.text.slice(b.start, b.end)}`);
  };

  it('gives each value a paragraph of its own after the line of its row or the one above, never joined to what is printed', async () => {
    const lines = ['Producto:', 'Tipo:', 'Descripci\xf3n de los hechos:', '', '', '', 'Firmado en Madrid.'];
    const x = await read(
      [
        page(lines, [
          // In the order of a form edited by hand, not that of the page.
          typed('72 660 500 700', 'Temperatura de 9 \xb0C\\ren la c\xe1mara 3.'),
          widget('110 720 200 735', '/FT /Ch /T (tipo) /Ff 131072 /Opt [[(1) (Menor)] [(2) (Mayor)]] /V (2)'),
          typed('130 737 300 751', 'Paracetamol 500 mg'),
        ]),
      ],
      form,
    );
    expect(x.text.split('\n\n')).toEqual(['Producto:', 'Paracetamol 500 mg', 'Tipo:', 'Mayor', 'Descripción de los hechos:', 'Temperatura de 9 °C\nen la cámara 3.', 'Firmado en Madrid.']);
    expect(x.status).toBe('complete');
  });

  it('never makes one figure of a printed limit and its result, nor of two results', async () => {
    const content = at('Aerobios', 72, 740) + at('max. 10', 220, 740) + at('UFC/g', 420, 740);
    expect(await paragraphs([page([], [typed('320 736 360 751', '100'), typed('370 736 410 751', '250')], content)], form)).toEqual(['Aerobios max. 10 UFC/g', '100', '250']);
    expect(await paragraphs([page(['Lote: ________ Fecha: ________'], [typed('100 737 150 751', 'L-041')])], form)).toEqual(['Lote: ________ Fecha: ________', 'L-041']);
    // One field over several printed blanks is one value.
    expect(await paragraphs([page(['________', '________'], [typed('72 716 200 751', 'Nada que informar.')])], form)).toEqual(['________ ________', 'Nada que informar.']);
  });

  it('does not give a value the caption of another field, as when captions are under theirs', async () => {
    const content = at('Firmado por', 72, 760) + at('Nombre', 72, 722, 9) + at('Cargo', 72, 692, 9);
    expect(await paragraphs([page([], [typed('72 732 260 746', 'Ana Perez'), typed('72 702 260 716', 'Responsable de QA')], content)], form)).toEqual(['Firmado por', 'Ana Perez', 'Nombre', 'Responsable de QA', 'Cargo']);
  });

  it('names a value as the file declares it for people, and never by its internal name', async () => {
    const declared = [typed('200 737 300 751', '12/03/2026', '/TU (Fecha de inicio:)'), typed('200 721 300 735', '500', '/TU ()'), typed('200 705 300 719', '')];
    expect(await paragraphs([page(['Inicio', 'Cantidad'], declared)], form)).toEqual(['Inicio', 'Fecha de inicio: 12/03/2026', 'Cantidad', '500']);
  });

  it.each([
    ['numbered', {}],
    ['bookmarked', { outline: ['1 Objeto', '2 Hechos', '3 Decision'] }],
  ])('keeps a %s heading with a field under it or beside it, and the value in its section', async (_, options) => {
    const content = at('1 Objeto', 72, 760) + at('Formulario.', 72, 744) + at('2 Hechos', 72, 710) + at('3 Decision', 72, 600) + at('La toma QA.', 72, 584);
    const x = await read([page([], [typed('72 640 500 704', '3 Temperaturas de 9 C'), typed('200 597 300 611', 'Aprobado')], content)], { ...form, ...options });
    expect(chunk(x).map((c) => [c.sectionPath, x.text.slice(c.start, c.end).split('\n\n').slice(1)])).toEqual([
      [['1 Objeto'], ['Formulario.']],
      [['2 Hechos'], ['3 Temperaturas de 9 C']],
      [['3 Decision'], ['Aprobado', 'La toma QA.']],
    ]);
  });

  it('keeps the values of a column under its headings, whichever column the file writes first', async () => {
    const left = at('1 Lote', 72, 740) + at('Texto uno.', 72, 724) + at('2 Equipo', 72, 700);
    const right = at('3 Causa', 320, 742) + at('Fecha:', 320, 660);
    const fields = [typed('72 680 200 694', 'E-7'), typed('320 680 500 730', 'Sonda'), typed('370 657 500 671', '12/03/2026')];
    const [first, second] = [['# 1 Lote', 'Texto uno.', '# 2 Equipo', 'E-7'], ['# 3 Causa', 'Sonda', 'Fecha:', '12/03/2026']];
    expect(await paragraphs([page([], fields, left + right)], form)).toEqual([...first, ...second]);
    expect(await paragraphs([page([], fields, right + left)], form)).toEqual([...second, ...first]);
  });

  describe.each([
    ['numbered headings', () => ({})],
    ['bookmarks', (outline: string[]) => ({ outline })],
  ])('gives the value beside a heading to that section, with %s', (_, titles) => {
    const beside = [typed('320 736 520 751', 'Rechazado'), typed('320 711 520 726', 'Temperatura de 9 C')];
    const body = at('3 Decision', 72, 740) + at('4 Motivo', 72, 715);
    const code = at('PNT-QA-014', 440, 800, 9);
    const sections = async (pages: PdfPage[], outline = ['3 Decision', '4 Motivo']) => {
      const x = await read(pages, { ...form, ...titles(outline) });
      return chunk(x).map((c) => [c.sectionPath.at(-1), x.text.slice(c.start, c.end).split('\n\n').slice(1).join('|')]).filter(([section]) => section !== undefined);
    };
    const expected = [['3 Decision', 'Rechazado'], ['4 Motivo', 'Temperatura de 9 C']];

    it.each([
      ['a header at the right', code],
      ['headers on two baselines', at('Laboratorio', 72, 806, 12) + code],
      ['a centred title', at('INFORME DE DESVIACION', 220, 790, 14)],
      ['a table’s header in two lines', at('Resultado', 320, 775) + at('obtenido', 320, 763) + at('Ensayo', 72, 769)],
    ])('under %s, written before the text or after it', async (_name, header) => {
      expect(await sections([page([], beside, header + body)])).toEqual(expected);
      expect(await sections([page([], beside, body + header)])).toMatchObject([expected[0], ['4 Motivo', expect.stringContaining('Temperatura de 9 C')]]);
    });

    it('under a header repeated on three pages, and for a box as for a value', async () => {
      const before = page([], [], code + at('2 Lote', 72, 740) + at('Lote ya liberado.', 72, 724));
      const last = page([], [], code + at('5 Firma', 72, 740) + at('La firma QA.', 72, 724));
      const all = ['2 Lote', '3 Decision', '4 Motivo', '5 Firma'];
      expect(await sections([before, page([], beside, code + body), last], all)).toEqual([['2 Lote', 'Lote ya liberado.'], ...expected, ['5 Firma', 'La firma QA.']]);
      const box = (y: number, state: string) => widget(`450 ${y} 460 ${y + 10}`, `/FT /Btn /T (c${y}) /V /${state} /AS /${state} /AP << /N << /On << >> /Off << >> >> >>`);
      expect(await sections([page([], [box(738, 'Off'), box(713, 'On')], code + body)])).toEqual([['3 Decision', '☐'], ['4 Motivo', '☒']]);
    });

    it('with nothing printed on its row, never to a section before the last heading above it', async () => {
      expect(await sections([page([], [typed('320 690 520 704', 'Sin rotulo')], code + body)])).toEqual([['4 Motivo', '4 Motivo|Sin rotulo']]);
    });

    it('in a second column, to the heading or the caption right above it', async () => {
      const left = at('1 Lote', 72, 740) + at('Texto uno.', 72, 724) + at('2 Equipo', 72, 700);
      const captioned = at('3 Causa', 320, 760) + at('Descripcion:', 320, 742);
      expect((await sections([page([], [typed('320 680 500 730', 'Sonda')], left + captioned)], ['1 Lote', '2 Equipo', '3 Causa'])).at(-1)).toEqual(['3 Causa', '3 Causa|Descripcion:|Sonda']);
    });
  });

  /** A box at x, drawn by object 6 in each of its states. */
  const button = (x: number, on: string, rest: string) => widget(`${x} 738 ${x + 10} 748`, `/FT /Btn /AP << /N << /${on} 6 0 R /Off 6 0 R >> >> ${rest}`);
  const boxes = (annotations: string[], options = plain) => paragraphs([page([], annotations)], { ...options, extra: [drawing('0 0 9 9 re S')] });

  it('marks a checkbox with the name the file declares for it, and alone without one, whatever its state is called', async () => {
    const box = (x: number, on: string, state: string, rest = '') => button(x, on, `/T (c${x}) /V /${state} /AS /${state} ${rest}`);
    const named = [box(76, 'Conforme', 'Conforme'), box(166, 'No#20conforme', 'Off'), box(256, 'On', 'On', '/TU (Pendiente de revisar)')];
    expect(await boxes(named)).toEqual(['☒', '☐', '☒ Pendiente de revisar']);
  });

  it('marks a radio group only when its value, its buttons and what is drawn agree', async () => {
    const group = (first: string, second: string, shared = '/V /Apto') => {
      const radio = (x: number, on: string, rest: string) => button(x, on, `/Ff 32768 ${rest} /Parent << /T (g) ${shared} >>`);
      return boxes([radio(76, 'Apto', first), radio(176, 'Dudoso', second)]);
    };
    expect(await group('/AS /Apto', '/AS /Off')).toEqual(['☒', '☐']);
    expect(await group('/AS /Apto /TU (Apto para uso)', '/AS /Off /TU (Dudoso)')).toEqual(['☒ Apto para uso', '☐ Dudoso']);
    expect(await group('/AS /Off', '/AS /Off', '/V /Off')).toEqual(['☐', '☐']);
    const undecided = ['\ufffd', '\ufffd'];
    // No value but a state, a value of neither, only a default, a value nothing draws.
    expect(await group('/AS /Apto', '/AS /Off', '')).toEqual(undecided);
    expect(await group('', '', '/V /Otro')).toEqual(undecided);
    expect(await group('/AS /Apto', '/AS /Off', '/DV /Apto')).toEqual(undecided);
    expect(await group('', '')).toEqual(undecided);
    // Two buttons with one export value, and one whose export value reads as the state for not ticked.
    const translated = async (options: string, value: string) => {
      const kid = (x: number, on: string) => ({ body: `<< /Type /Annot ${button(x, on, `/Ff 32768 /AS /${on === value ? on : 'Off'} /Parent 9 0 R`)} >>` });
      const parent = { body: `<< /FT /Btn /Ff 32768 /T (g) /V /${value} /Kids [7 0 R 8 0 R] /Opt [${options}] >>` };
      return paragraphs([page([], ['7 0 R', '8 0 R'])], { ...plain, extra: [drawing('0 0 9 9 re S'), kid(76, '0'), kid(176, '1'), parent] });
    };
    expect(await translated('(Apto) (Dudoso)', '1')).toEqual(['☐', '☒']);
    expect(await translated('(Igual) (Igual)', '1')).toEqual(undecided);
    expect(await translated('(On) (Off)', 'Off')).toEqual(undecided);
  });

  it('marks as undecided a group whose value and drawn state contradict each other', async () => {
    const group = async (value: string, first: string, second: string) => {
      const kid = (x: number, on: string, state: string) => ({ body: `<< /Type /Annot ${button(x, on, `/Ff 32768 /AS /${state} /Parent << /T (g) /V /${value} >>`)} >>` });
      return paragraphs([page([], ['7 0 R', '8 0 R'])], { ...plain, extra: [drawing('0 0 9 9 re S'), kid(76, 'Apto', first), kid(176, 'Dudoso', second)] });
    };
    expect(await group('Apto', 'Apto', 'Off')).toEqual(['☒', '☐']);
    for (const [value, first, second] of [['Apto', 'Off', 'Off'], ['Apto', 'Off', 'Dudoso'], ['Apto', 'Apto', 'Dudoso'], ['Off', 'Off', 'Dudoso']] as const) expect(await group(value, first, second)).toEqual(['\ufffd', '\ufffd']);
    const box = async (rest: string) => paragraphs([page([], ['7 0 R'])], { ...plain, extra: [drawing('0 0 9 9 re S'), { body: `<< /Type /Annot ${button(76, 'Apto', `/T (c) ${rest}`)} >>` }] });
    expect(await box('/V /Off /AS /Apto')).toEqual(['\ufffd']);
    expect(await box('/V /Apto /AS /Off')).toEqual(['\ufffd']);
  });

  it('reads what a field shows, not another value it stores', async () => {
    const shown = async (value: string, ops: string) => (await paragraphs([page([], [typed('140 737 300 751', value, '/AP << /N 6 0 R >>')])], { ...plain, extra: [drawing(`BT /Helv 11 Tf 2 4 Td ${ops} ET`)] })).join('|');
    expect(await shown('100', '(10) Tj')).toBe('10');
    expect(await shown('No conforme', '(conforme) Tj')).toBe('conforme');
    // A box for each letter only spaces the value out.
    expect(await shown('L041', '(L) Tj 20 0 Td (0) Tj 20 0 Td (4) Tj 20 0 Td (1) Tj')).toBe('L041');
    expect(await paragraphs([page([], [widget('140 737 300 751', '/T (r) /FT /Ch /Opt [[(1) (Menor)] [(1) (Mayor)]] /V (1)')])], form)).toEqual(['\ufffd']);
  });

  it('does not take for an answer a default value, unless the field’s own dictionary has it as its value', async () => {
    const field = async (rest: string, options = form) => (await paragraphs([page([], ['6 0 R'])], { ...options, extra: [{ body: `<< /Type /Annot ${widget('140 737 300 751', `/T (r) ${rest}`)} >>` }] })).join('|');
    expect(await field('/FT /Tx /DV (Conforme) /V (Conforme)')).toBe('Conforme');
    expect(await field('/FT /Tx /DV (Conforme)', plain)).toBe('');
    // It may be drawn: pdf.js gives the same for both.
    expect(await field('/FT /Tx /DV (Conforme)')).toBe('\ufffd');
    // «/V» inside a string, a name, a nested dictionary, a comment or without a value is not the key.
    for (const [value, rest] of [
      ['5 % p/V', '/DV (5 % p/V)'],
      ['a \\\\) /V (b', '/DV (a \\) /V \\(b)'],
      ['5', '/DV (5) /TM (\\(/V \\(5) /MK << /V (5) >> /Q 0 % /V (5)\n'],
      ['V', '/DV (V) /TI /V'],
      ['5', '/DV (5) /V null'],
    ] as const) expect([value, await field(`/FT /Tx ${rest}`, plain)]).toEqual([value, '']);
    expect(await field('/FT /Tx /DV (5) /#56 (5)', plain)).toBe('5');
    const tick = '/FT /Btn /DV /On /AP << /N << /On << >> /Off << >> >> >>';
    expect([await field(`${tick} /AS /On`), await field(`${tick} /AS /Off`), await field(tick)]).toEqual(['☒', '☐', '\ufffd']);
  });

  it('gives a note a paragraph of its own, and nothing for a hidden field, a password, a comment or a button', async () => {
    const annotations = [
      '/Subtype /FreeText /F 4 /Rect [140 737 300 751] /DA (/Helv 11 Tf) /Contents (Conforme con reservas)',
      '/Subtype /Text /F 4 /Rect [400 737 410 751] /Contents (Comentario)',
      widget('72 700 200 712', '/F 2 /FT /Tx /T (o) /V (Oculto)').replace('/F 4 ', ''),
      typed('72 680 200 692', 'Clave', '/Ff 8192'),
      // A barcode, which pdf.js does not show.
      typed('72 640 200 652', 'Codigo', '/PMD << /Symbology /QRCode >>'),
      widget('72 660 200 672', '/FT /Btn /T (b) /Ff 65536 /MK << /CA (Enviar) >>'),
    ];
    expect(await paragraphs([page(['Resultado:'], annotations)], form)).toEqual(['Resultado:', 'Conforme con reservas']);
  });

  it('does not count a scan with fields over it as read', async () => {
    const x = await read([page(['Texto.'], []), { ...page([], [typed('72 700 200 712', 'L-041')]), image: true }], form);
    expect([x.text, x.status, x.pagesWithoutText]).toEqual(['Texto.\n\nL-041', 'with_gaps', [2]]);
  });
});

describe('values in the margins', () => {
  const form = { catalogExtra: '/AcroForm << /NeedAppearances true /Fields [] >> ' };
  const value = (n: string) => `/Annots [<< /Type /Annot /Subtype /Widget /F 4 /Rect [110 797 200 811] /FT /Tx /T (h) /V (${n}) >>] `;

  it('never takes the values of a page for its number, and finds the header they are written in', async () => {
    const alone = await read(['4', '9', '6'].map((n) => ({ lines: [`Lectura ${n}.`], extra: value(n) })), form);
    expect(alone.text).toBe('4\n\nLectura 4.\n\n9\n\nLectura 9.\n\n6\n\nLectura 6.');
    const page = (n: string, lines: string[], image = false) => ({ header: 'Lote:', lines, image, extra: value(n) });
    const headed = await read([page('L-1', ['Uno.']), page('L-2', ['Dos.']), page('L-3', [], true)], form);
    expect([headed.text, headed.status, headed.pagesWithoutText]).toEqual(['L-1\n\nUno.\n\nL-2\n\nDos.\n\nL-3', 'with_gaps', [3]]);
  });
});

describe('words cut at the end of a line', () => {
  it('joins them, without the hyphen only when the document writes the word whole elsewhere', async () => {
    expect(await text([['Se abre una investi-', 'gaci\xf3n con enfoque risk-', 'based y un back-', 'up diario.', '', 'La investigaci\xf3n sigue.']])).toBe(
      'Se abre una investigación con enfoque risk-based y un back-up diario.\n\nLa investigación sigue.',
    );
    // Written both ways, the hyphen stays: which one is meant is not known.
    expect(await text([['La re-', 'evaluaci\xf3n.', '', 'Una reevaluaci\xf3n y otra re-evaluaci\xf3n.']])).toBe('La re-evaluación.\n\nUna reevaluación y otra re-evaluación.');
  });

  it('keeps apart a suspended hyphen, a dash, a range and a line that starts another sentence', async () => {
    expect(await text([['Controles pre-', 'y post-', 'operatorios del lote A-', 'Bis, de 10-', '20 unidades -', 'todas.']])).toBe('Controles pre- y post-operatorios del lote A- Bis, de 10- 20 unidades - todas.');
  });
});

describe('bookmarks and headings', () => {
  const paths = async (...args: Parameters<typeof read>) => chunk(await read(...args)).map((c) => c.sectionPath);

  it('takes a bookmarked title printed again in a margin for the page’s header, so its text keeps its section', async () => {
    const page = (lines: string[], image = false) => ({ header: 'Procedimiento de limpieza', lines, image });
    const outline = ['Procedimiento de limpieza', '1 Objeto'];
    const x = await read([page(['1 Objeto', 'Uno.']), page(['Dos.']), page([], true)], { outline });
    expect(chunk(x).map((c) => [c.sectionPath, c.pageStart, c.pageEnd])).toEqual([[['1 Objeto'], 1, 2]]);
    expect([x.status, x.pagesWithoutText]).toEqual(['with_gaps', [3]]);
    // A chapter's title in the header of the page where the chapter starts, and of the next one.
    expect(await paths([{ header: '1 Objeto', lines: ['Uno.', '1.1 Detalle', 'Dos.'] }, { header: '1 Objeto', lines: ['Tres.'] }], { outline: ['1 Objeto', '1.1 Detalle'] })).toEqual([['1 Objeto'], ['1.1 Detalle']]);
  });

  it('never drops a title on the page its bookmark leads to, however often it was listed before', async () => {
    const top = (title: string, line: string) => ({ header: title, lines: [line] });
    const list = ['1 Objeto', 'Tiene dos anexos:', 'Anexo I', 'Anexo II'];
    const outline: [string, number][] = [['1 Objeto', 1], ['Anexo I', 2], ['Anexo II', 3]];
    const x = await read([list, top('Anexo I', 'Limite: 3520.'), top('Anexo II', 'Limite: 352000.')], { outline });
    expect(x.text.slice(x.text.indexOf('Anexo II') + 10)).toBe('Anexo I\n\nLimite: 3520.\n\nAnexo II\n\nLimite: 352000.');
    expect(chunk(x).slice(-2).map((c) => c.sectionPath)).toEqual([['Anexo I'], ['Anexo II']]);
    // Even when every bookmark leads to the first page: once in a margin is no header.
    expect((await read([list, top('Anexo I', 'Limite: 3520.')], { outline: ['Anexo I'] })).text).toContain('Anexo I\n\nLimite: 3520.');
  });

  it('keeps a bookmarked title repeated in the body, and one two bookmarks share wherever it is', async () => {
    const body = await read([['Resumen', 'Uno.'], ['Resumen', 'Dos.']], { outline: ['Resumen'] });
    expect(body.blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'heading', 'paragraph']);
    expect(await paths([{ header: 'General', lines: ['Uno.'] }, { lines: ['Otro', 'Dos.'] }, { header: 'General', lines: ['Tres.'] }], { outline: ['General', 'Otro', 'General'] })).toEqual([['General'], ['Otro'], ['General']]);
  });

  it('reads the numbered headings when no bookmark is a line of the text, and the bookmarks when one is', async () => {
    const lines = ['1 Objeto', 'Uno.', '2 Alcance', 'Dos.'];
    expect(await paths([lines], { outline: ['PNT-014.docx'] })).toEqual([['1 Objeto'], ['2 Alcance']]);
    expect(await paths([lines], { outline: ['Objeto', 'Alcance'] })).toEqual([['1 Objeto'], ['2 Alcance']]);
    expect(await paths([lines], { outline: ['2 Alcance'] })).toEqual([[], ['2 Alcance']]);
  });
});

describe('page labels', () => {
  it('cleans what a database cannot store, and gives none for an empty one', async () => {
    const labels = async (prefix: string) => (await read([['Texto.']], { catalogExtra: `/PageLabels << /Nums [0 << ${prefix} >>] >> ` })).pages?.[0]?.label;
    expect(await labels('/S /D /P (\\000A)')).toBe('A1');
    expect(await labels('/S /D /P (A\\000)')).toBe('A1');
    expect(await labels('/P (\\000)')).toBeNull();
  });
});