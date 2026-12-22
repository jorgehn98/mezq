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
    ['a small rise', 7, 2],
    ['a large rise', 7, 5],
  ])('keeps an exponent on its line and marks it, as drawn by %s', async (_, size, rise) => {
    const x = await read([runs(['Recuento: 1 \xd7 10'], ['6', size, rise], [' UFC/ml; 10'], ['-3', size, rise], [' M en el lote'])]);
    expect(x.blocks.map((b) => [b.kind, x.text.slice(b.start, b.end)])).toEqual([['paragraph', 'Recuento: 1 × 10⁶ UFC/ml; 10⁻³ M en el lote']]);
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
    expect(x.text).toBe('Producto: Paracetamol 500 mg Tipo: Mayor Descripción de los hechos: Temperatura de 9 °C\nen la cámara 3.\n\nFirmado en Madrid.');
    expect(x.status).toBe('complete');
  });

  it('puts two values over one printed line, each after its own label', async () => {
    expect(await text([page(['Lote: ______________ Fecha: ______________'], [typed('100 737 180 751', 'L-041'), typed('222 737 300 751', '12/03/2026')])], form)).toMatch(/^Lote: _*\s?L-041 _+ Fecha: _*\s?12\/03\/2026 _*$/);
  });

  it('marks the boxes ticked and those that are not, beside their options', async () => {
    const box = (x: number, state: string, rest = '') => widget(`${x} 738 ${x + 10} 748`, `/FT /Btn /T (c${x}) /V /${state} /AS /${state} ${states} ${rest}`);
    const content = 'BT /F1 11 Tf 90 740 Td (Conforme) Tj 90 0 Td (No conforme) Tj 90 0 Td (Pendiente) Tj ET\n';
    expect(await text([page([], [box(76, 'On'), box(166, 'Off'), box(256, 'On', '/Ff 32768 /Parent << /V /On >>')], content)], form)).toBe('☒ Conforme ☐ No conforme ☒ Pendiente');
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
    expect(await paths([{ header: '1 Objeto', lines: ['1 Objeto', 'Uno.', '1.1 Detalle', 'Dos.'] }, { header: '1 Objeto', lines: ['Tres.'] }], { outline: ['1 Objeto', '1.1 Detalle'] })).toEqual([['1 Objeto'], ['1.1 Detalle']]);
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