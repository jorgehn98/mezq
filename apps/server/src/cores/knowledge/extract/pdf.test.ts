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
    ['letters almost as large', 10, 4],
  ])('marks a raised digit it cannot tell from its line, never 106 nor 10⁶: %s', async (_, size, rise) => {
    expect(await text([runs(['Recuento: 1 x 10'], ['6', size, rise], [' UFC/ml'])])).toBe('Recuento: 1 x 10\ufffd UFC/ml');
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
  const page = (lines: string[], annotations: string[], content = ''): PdfPage => ({ lines, content, extra: `/Annots [${annotations.map((a) => `<< /Type /Annot ${a} >>`).join(' ')}] ` });
  // textPdf draws its lines at x = 72 and y = 740, 724, 708…
  const widget = (rect: string, rest: string) => `/Subtype /Widget /F 4 /Rect [${rect}] ${rest}`;
  const typed = (rect: string, value: string, rest = '') => widget(rect, `/FT /Tx /T (t${rect}) /V (${value}) ${rest}`);
  const form = { catalogExtra: '/AcroForm << /NeedAppearances true /Fields [] >> ' };
  const states = '/AP << /N << /On << >> /Off << >> >> >>';

  it('puts what was typed and chosen after its label, on its row or under it', async () => {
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
    expect(x.text).toBe('Producto: Paracetamol 500 mg\nTipo: Mayor\nDescripción de los hechos: Temperatura de 9 °C\nen la cámara 3.\n\nFirmado en Madrid.');
    expect(x.status).toBe('complete');
  });

  it('puts the values over the blanks of one printed line each after its own, and apart when the blanks do not add up', async () => {
    const lot = typed('100 737 180 751', 'L-041');
    const date = (value: string) => typed('222 737 300 751', value);
    const printed = 'Lote: ______________ Fecha: ______________';
    expect(await text([page([printed], [lot, date('12/03/2026')])], form)).toBe('Lote: ______________ L-041\nFecha: ______________ 12/03/2026');
    expect(await text([page([printed], [typed('100 737 180 751', ''), date('12/03/2026')])], form)).toBe('Lote: ______________\nFecha: ______________ 12/03/2026');
    expect(await text([page([printed], [date('12/03/2026')])], form)).toBe(`${printed}\n\n12/03/2026`);
  });

  /** Text at a place of the page, for forms that are not a column of lines. */
  const at = (t: string, x: number, y: number) => `BT /F1 11 Tf ${x} ${y} Td (${t}) Tj ET\n`;

  const lines = async (...args: Parameters<typeof text>) => (await text(...args)).split(/\n+/);

  it('gives a tall field the label above it, not those of the column at its side', async () => {
    const content = at('Lote:', 72, 740) + at('Producto:', 72, 720) + at('Tipo:', 72, 700) + at('Causa:', 320, 740);
    const left = [typed('110 736 200 751', 'L-041'), typed('130 716 260 731', 'Paracetamol'), typed('110 696 260 711', 'Menor')];
    expect(await lines([page([], [...left, typed('320 690 540 732', 'Fallo de la sonda')], content)], form)).toEqual(['Lote: L-041', 'Producto: Paracetamol', 'Tipo: Menor', 'Causa: Fallo de la sonda']);
    // Without a label above, the ones at its side are three: the value stands alone.
    expect(await lines([page([], [...left, typed('320 690 540 750', 'Fallo de la sonda')], content.replace('(Causa:)', '()'))], form)).toEqual(['Lote: L-041', 'Producto: Paracetamol', 'Tipo: Menor', 'Fallo de la sonda']);
  });

  it('goes by the place of labels, not by the order they are drawn in, and an empty field keeps its label', async () => {
    const columns = at('Caducidad:', 320, 740) + at('Cantidad:', 320, 720) + at('Lote:', 72, 740) + at('Fabricado:', 72, 720);
    const values = [typed('110 736 200 751', 'L-041'), typed('390 736 500 751', '12/2028'), typed('140 716 200 731', '12/2025'), typed('390 716 500 731', '500')];
    expect((await lines([page([], values, columns)], form)).sort()).toEqual(['Caducidad: 12/2028', 'Cantidad: 500', 'Fabricado: 12/2025', 'Lote: L-041']);
    const row = at('Caduca:', 320, 740) + at('Fabricado:', 72, 740);
    expect(await text([page([], [typed('130 736 200 751', ''), typed('370 736 500 751', '12/03/2026')], row)], form)).toBe('Caduca: 12/03/2026\nFabricado:');
  });

  it('leaves on a line of its own a value with two possible labels, or with an empty field before it', async () => {
    const table = at('Ensayo', 72, 740) + at('Inicial', 200, 740) + at('Final', 320, 740) + at('pH', 72, 722);
    expect(await text([page([], [typed('200 718 260 733', '7,1')], table)], form)).toBe('Ensayo Inicial Final\n\npH\n\n7,1');
    // Nothing at its side, the label right above is its own.
    expect(await text([page([], [typed('320 720 380 735', '8,5')], at('Minimo', 200, 740) + at('Maximo', 320, 740))], form)).toBe('Minimo\nMaximo 8,5');
    const cells = at('Recuento', 72, 740);
    expect(await text([page([], [typed('200 736 260 751', ''), typed('320 736 380 751', '120')], cells)], form)).toBe('Recuento\n\n120');
    expect(await text([page([], [typed('200 736 260 751', '110'), typed('320 736 380 751', '120')], cells)], form)).toBe('Recuento 110 120');
  });

  it('marks the boxes ticked and those that are not, beside their options', async () => {
    const box = (x: number, state: string, rest = '') => widget(`${x} 738 ${x + 10} 748`, `/FT /Btn /T (c${x}) /V /${state} /AS /${state} ${states} ${rest}`);
    const content = 'BT /F1 11 Tf 90 740 Td (Conforme) Tj 90 0 Td (No conforme) Tj 90 0 Td (Pendiente) Tj ET\n';
    expect(await text([page([], [box(76, 'On'), box(166, 'Off'), box(256, 'On', '/Ff 32768 /Parent << /V /On >>')], content)], form)).toBe('☒ Conforme\n☐ No conforme\n☒ Pendiente');
    // After its option when it is nearer, and alone when it is as near to the one at each side.
    const between = (x: number) => page([], [box(x, 'On')], 'BT /F1 11 Tf 72 740 Td (Conforme) Tj 90 0 Td (No conforme) Tj ET\n');
    expect(await text([between(120)], form)).toBe('Conforme ☒\nNo conforme');
    expect(await text([between(135)], form)).toBe('Conforme\nNo conforme\n\n☒');
    // As near to both, but a row of box and option by turns leaves no doubt; one that starts and ends with text does.
    const turns = 'BT /F1 11 Tf 90 740 Td (Conforme) Tj 65 0 Td (No conforme) Tj ET\n';
    const boxes = [box(76, 'Off'), box(141, 'On')];
    expect(await text([page([], boxes, turns)], form)).toBe('☐ Conforme\n☒ No conforme');
    expect(await text([page([], boxes, `${turns}BT /F1 11 Tf 30 740 Td (Estado:) Tj ET\n`)], form)).toBe('☐ Conforme\nNo conforme\nEstado:\n\n☒');
  });

  it('marks a radio button whose state it cannot tell, and reads the others', async () => {
    const button = (x: number, on: string, rest: string, group = '/V /1') => widget(`${x} 738 ${x + 10} 748`, `/FT /Btn /Ff 32768 /AP << /N << /${on} << >> /Off << >> >> >> ${rest} /Parent << /T (g) ${group} >>`);
    const content = 'BT /F1 11 Tf 90 740 Td (Conforme) Tj 100 0 Td (No conforme) Tj ET\n';
    const states = (first: string, second: string, group?: string) => text([page([], [button(76, '0', first, group), button(176, '1', second, group)], content)], form);
    expect(await states('/AS /Off', '/AS /1')).toBe('☐ Conforme\n☒ No conforme');
    expect(await states('', '', '/V /Off')).toBe('☐ Conforme\n☐ No conforme');
    const undecided = '\ufffd Conforme\n\ufffd No conforme';
    // Two buttons with one export value, one marked only by its appearance, a value of neither, and a default.
    const names = '/Opt [(Opcion) (Opcion)]';
    expect(await states(`/AS /Off ${names}`, `/AS /1 ${names}`)).toBe(undecided);
    expect(await states('/AS /0', '/AS /Off', '')).toBe(undecided);
    expect(await states('', '', '/V /7')).toBe(undecided);
    expect(await states('', '', '/DV /1')).toBe(undecided);
  });

  it('reads what a field shows, not another value it stores, nor a default nobody chose', async () => {
    const shown = async (value: string, ops: string) => {
      const stream = `BT /Helv 11 Tf 2 4 Td ${ops} ET`;
      const pdf = textPdf([page(['Resultado:'], [typed('140 737 300 751', value, '/AP << /N 6 0 R >>')])], { catalogExtra: '/AcroForm << /Fields [] >> ', extra: [{ body: `<< /Type /XObject /Subtype /Form /BBox [0 0 160 14] /Resources << /Font << /Helv 3 0 R >> >> /Length ${stream.length} >>`, stream: Buffer.from(stream, 'latin1') }] });
      return (await extract(pdf, 'pdf', 'document')).text;
    };
    expect(await shown('100', '(10) Tj')).toBe('Resultado: 10');
    expect(await shown('No conforme', '(conforme) Tj')).toBe('Resultado: conforme');
    // A box for each letter only spaces the value out.
    expect(await shown('L041', '(L) Tj 20 0 Td (0) Tj 20 0 Td (4) Tj 20 0 Td (1) Tj')).toBe('Resultado: L041');

    const only = (rest: string, options = form) => text([page(['Resultado:'], [widget('140 737 300 751', `/T (r) ${rest}`)])], options);
    expect(await only('/FT /Tx /DV (Conforme)', { catalogExtra: '/AcroForm << /Fields [] >> ' })).toBe('Resultado:');
    // Drawn from its value or not, pdf.js gives the default in both cases.
    expect(await only('/FT /Tx /DV (Conforme)')).toBe('Resultado: \ufffd');
    expect(await only('/FT /Ch /Opt [[(1) (Menor)] [(1) (Mayor)]] /V (1)')).toBe('Resultado: \ufffd');
  });

  it('reads a value equal to its default when the file says it is the value', async () => {
    const field = '<< /Type /Annot /Subtype /Widget /F 4 /Rect [140 737 300 751] /FT /Tx /T (r) /DV (Conforme) /V (Conforme) >>';
    const pdf = textPdf([{ lines: ['Resultado:'], extra: '/Annots [6 0 R] ' }], { ...form, extra: [{ body: field }] });
    expect((await extract(pdf, 'pdf', 'document')).text).toBe('Resultado: Conforme');
    const tick = '<< /Type /Annot /Subtype /Widget /F 4 /Rect [140 738 150 748] /FT /Btn /T (c) /DV /On /AP << /N << /On << >> /Off << >> >> >> STATE >>';
    const box = async (state: string) => (await extract(textPdf([{ lines: ['Conforme'], extra: '/Annots [6 0 R] ' }], { ...form, extra: [{ body: tick.replace('STATE', state) }] }), 'pdf', 'document')).text;
    expect([await box('/AS /On'), await box('/AS /Off'), await box('')]).toEqual(['Conforme ☒', 'Conforme ☐', 'Conforme \ufffd']);
  });

  it('reads the notes written over the page, and no hidden field, password, comment or button', async () => {
    const x = await read(
      [
        page(
          ['Resultado:'],
          [
            '/Subtype /FreeText /F 4 /Rect [140 737 300 751] /DA (/Helv 11 Tf) /Contents (Conforme con reservas)',
            '/Subtype /Text /F 4 /Rect [400 737 410 751] /Contents (Comentario)',
            widget('72 700 200 712', '/F 2 /FT /Tx /T (o) /V (Oculto)').replace('/F 4 ', ''),
            typed('72 680 200 692', 'Clave', '/Ff 8192'),
            // A barcode, which pdf.js does not show.
            typed('72 640 200 652', 'Codigo', '/PMD << /Symbology /QRCode >>'),
            widget('72 660 200 672', '/FT /Btn /T (b) /Ff 65536 /MK << /CA (Enviar) >>'),
          ],
        ),
      ],
      form,
    );
    expect(x.text).toBe('Resultado: Conforme con reservas');
  });

  it('does not read a numbered label with its value as a heading, nor a scan with fields as read', async () => {
    const x = await read([page(['1 Producto:'], [typed('140 737 300 751', 'Paracetamol')]), { ...page([], [typed('72 700 200 712', 'L-041')]), image: true }], form);
    expect(x.blocks.map((b) => b.kind)).toEqual(['paragraph', 'paragraph']);
    expect([x.text, x.status, x.pagesWithoutText]).toEqual(['1 Producto: Paracetamol\n\nL-041', 'with_gaps', [2]]);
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