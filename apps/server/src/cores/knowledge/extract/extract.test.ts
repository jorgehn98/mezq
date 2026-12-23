import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { embeddedWorkbook, paragraphStyle, rotatedPdf, textPdf, wordDocx } from '../testing/documents.ts';
import { openZip } from '../../../kernel/files.ts';
import { DOCX_ZIP_LIMITS, extract as extractWith, ExtractionError, MAX_CHARS, type AnchorProfile, type Extraction, type SourceFormat } from './index.ts';

/** As the isolated task runs it, here in the test's own process. */
const extract = (bytes: Uint8Array, format: SourceFormat, profile: AnchorProfile) => extractWith(bytes, format, profile, (b) => openZip(b, DOCX_ZIP_LIMITS));

const fixture = (name: string) => readFileSync(new URL(`../testing/fixtures/${name}`, import.meta.url));
/** Each block as `kind[level]@anchor text`, to compare with what the fixture shows. */
const outline = (x: Extraction) => x.blocks.map((b) => `${b.kind}${b.level ?? ''}@${b.page ?? b.paragraph} ${x.text.slice(b.start, b.end)}`);
const refusal = (promise: Promise<unknown>) => promise.then(() => 'extracted', (error: unknown) => (error instanceof ExtractionError ? error.code : error));

describe('PDF', () => {
  it('reads LibreOffice’s PDF with its printed page labels, bookmarked headings and no running headers', async () => {
    const x = await extract(fixture('libreoffice.pdf'), 'pdf', 'document');
    expect(x.status).toBe('complete');
    expect(x.pages?.map((p) => [p.number, p.label])).toEqual([
      [1, 'i'],
      [2, '1'],
      [3, '2'],
      [4, '3'],
    ]);
    // Header and footer of every page (make-libreoffice.py) are not text of the document.
    expect(x.text).not.toContain('PNT-QA-014');
    expect(x.text).not.toContain('Documento sintético para pruebas');
    expect(outline(x).filter((b) => b.startsWith('heading'))).toEqual([
      'heading1@2 1 Objeto',
      'heading1@2 2 Alcance',
      'heading1@3 3 Responsabilidades',
      'heading2@3 3.1 Garantía de calidad',
      'heading2@3 3.2 Producción',
      'heading1@4 4 Tendencias',
    ]);
    expect(outline(x)).toContain('paragraph@3 Crítica 15 días');
    // Every block lies inside the span of its page.
    for (const b of x.blocks) {
      const page = x.pages?.[(b.page as number) - 1];
      expect(b.start >= (page?.start ?? -1) && b.end <= (page?.end ?? -1)).toBe(true);
    }
  });

  it('finds no text in a scan and says it needs OCR', async () => {
    const x = await extract(fixture('scanned.pdf'), 'pdf', 'document');
    expect({ status: x.status, text: x.text, blocks: x.blocks.length, without: x.pagesWithoutText }).toEqual({ status: 'requires_ocr', text: '', blocks: 0, without: [1, 2, 3, 4] });
  });

  it('marks a document with a page without text as extracted with gaps, keeping the rest', async () => {
    const x = await extract(fixture('gaps.pdf'), 'pdf', 'document');
    expect(x.status).toBe('with_gaps');
    expect(x.pagesWithoutText).toEqual([4]);
    expect(x.text).toContain('3.2 Producción');
    expect(x.text).not.toContain('Tendencias');
  });

  it('takes numbered lines as headings when the PDF has no bookmarks, and splits paragraphs at gaps', async () => {
    const pdf = textPdf([['1 Objeto', 'Primera línea del objeto,', 'que sigue aquí.', '', 'Otro párrafo.', '1.1 Detalle', 'Texto del detalle.']]);
    const x = await extract(pdf, 'pdf', 'document');
    expect(outline(x)).toEqual(['heading1@1 1 Objeto', 'paragraph@1 Primera línea del objeto, que sigue aquí.', 'paragraph@1 Otro párrafo.', 'heading2@1 1.1 Detalle', 'paragraph@1 Texto del detalle.']);
    expect(x.pages).toEqual([{ number: 1, label: null, start: 0, end: x.text.length }]);
  });

  it('keeps a line at the top of every page whose figures change from page to page', async () => {
    const pages = [4, 9, 6].map((v, i) => ({ header: `Temperatura: ${v} °C`, lines: [`Lectura ${i + 1} de la cámara.`] }));
    const x = await extract(textPdf(pages), 'pdf', 'document');
    expect(x.text).toBe('Temperatura: 4 °C\n\nLectura 1 de la cámara.\n\nTemperatura: 9 °C\n\nLectura 2 de la cámara.\n\nTemperatura: 6 °C\n\nLectura 3 de la cámara.');
  });

  it.each(['MEZQ0001001', 'MEZQ-0001001', 'QA 0001001'])('drops a Bates number in a margin that counts up page by page (%s), as a page number', async (first) => {
    const pages = [0, 1, 2].map((n) => ({ footer: first.replace(/\d+$/, (d) => String(Number(d) + n).padStart(d.length, '0')), lines: [`Lectura ${n + 1} de la cámara.`] }));
    const x = await extract(textPdf(pages), 'pdf', 'document');
    expect(x.text).toBe('Lectura 1 de la cámara.\n\nLectura 2 de la cámara.\n\nLectura 3 de la cámara.');
  });

  it.each([
    ['numbers that do not grow page after page', ['Lote 1234', 'Lote 8654', 'Lote 3290']],
    ['a number that repeats', ['Lote 1234', 'Lote 1234', 'Lote 1235']],
    ['numbers that grow by more than the pages do', ['Lote 1234', 'Lote 1520', 'Lote 8900']],
  ])('keeps a lot number in a margin that is no pagination: %s', async (_, footers) => {
    const pages = footers.map((footer, n) => ({ footer, lines: [`Lectura ${n + 1} de la cámara.`] }));
    for (const profile of ['document', 'eudralex-numbered'] as const) {
      const x = await extract(textPdf(pages), 'pdf', profile);
      for (const footer of footers) expect(x.text).toContain(footer);
    }
  });

  it('drops a running header and a paginated footer, and counts a page left with nothing else as without text', async () => {
    const page = (n: number, lines: string[], image = false) => ({ header: 'PNT-QA-014 · Uso interno', footer: `Página ${n} de 3`, lines, image });
    const x = await extract(textPdf([page(1, ['Primera página.']), page(2, ['Segunda página.']), page(3, [], true)]), 'pdf', 'document');
    expect(x.text).toBe('Primera página.\n\nSegunda página.');
    expect([x.status, x.pagesWithoutText]).toEqual(['with_gaps', [3]]);
  });

  it('drops only lines in the page’s margins, and not the first time one is a bookmarked heading', async () => {
    const page = (lines: string[]) => ({ header: 'Procedimiento de limpieza', lines });
    // The same words in every top margin, bookmarked: a heading once, and the page's header after it.
    const bookmarked = await extract(textPdf([page(['Uno.']), page(['Dos.']), page(['Tres.'])], { outline: ['Procedimiento de limpieza'] }), 'pdf', 'document');
    expect(outline(bookmarked).filter((b) => b.startsWith('heading'))).toEqual(['heading1@1 Procedimiento de limpieza']);
    // The same line in the body of every page is text, not a header.
    const inBody = await extract(textPdf([['Intro.', 'Nota fija.'], ['Otra.', 'Nota fija.'], ['Más.', 'Nota fija.']].map((lines) => ({ lines }))), 'pdf', 'document');
    expect(inBody.text.match(/Nota fija/g)).toHaveLength(3);
  });

  it.each([
    // /Rotate 90: the top of the page as shown is its own space's left edge (small x).
    [90, (i: number) => [
      { text: 'Informe trimestral · Uso interno', x: 20, y: 100 },
      { text: `Lectura ${i} de la cámara.`, x: 100, y: 100 },
      { text: 'Nota al margen fija', x: 300, y: 20 },
    ]],
    // /Rotate 270: the top as shown is the right edge (large x), and the text runs the other way.
    [270, (i: number) => [
      { text: 'Informe trimestral · Uso interno', x: 575, y: 760 },
      { text: `Lectura ${i} de la cámara.`, x: 500, y: 760 },
      { text: 'Nota al margen fija', x: 300, y: 820 },
    ]],
  ] as const)('finds running headers in the margins of a page shown rotated by %i degrees, and keeps text at its sides', async (rotate, page) => {
    const x = await extract(rotatedPdf(rotate, [1, 2, 3].map((i) => page(i))), 'pdf', 'document');
    expect(x.text).not.toContain('Informe trimestral');
    expect(x.text.match(/Nota al margen fija/g)).toHaveLength(3);
    expect(x.text).toContain('Lectura 2 de la cámara.');
  });

  it('reads the corpus’ numbering with its own anchor profile', async () => {
    const pdf = textPdf([['CHAPTER IV', 'Article 46', 'The holder of a manufacturing authorisation shall comply.']]);
    expect(outline(await extract(pdf, 'pdf', 'eurlex-articles'))).toEqual([
      'heading1@1 CHAPTER IV',
      'heading2@1 Article 46',
      'paragraph@1 The holder of a manufacturing authorisation shall comply.',
    ]);
  });

  it('refuses, as a second structural layer, a PDF with document JavaScript or an attached file', async () => {
    const js = textPdf([['Texto']], { catalogExtra: '/Names << /JavaScript << /Names [(a) << /S /JavaScript /JS (app.alert(1)) >>] >> >> ' });
    const attached = textPdf([['Texto']], { pageExtra: '/Annots [<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 10 10] /FS << /Type /Filespec /F (a.txt) >> >>] ' });
    expect(await refusal(extract(js, 'pdf', 'document'))).toBe('pdf_javascript');
    expect(await refusal(extract(attached, 'pdf', 'document'))).toBe('pdf_embedded_file');
  });

  it('refuses bytes pdf.js cannot read', async () => {
    expect(await refusal(extract(Buffer.from('%PDF-1.7\nnothing else'), 'pdf', 'document'))).toBe('pdf_unreadable');
  });
});

describe('DOCX', () => {
  it('reads LibreOffice’s DOCX: heading styles, paragraph numbers, table rows, a tab and a line break', async () => {
    const x = await extract(fixture('libreoffice.docx'), 'docx', 'document');
    expect(x.status).toBe('complete');
    expect(x.pages).toBeNull();
    expect(outline(x)).toEqual([
      'heading1@1 Procedimiento de investigación de desviaciones',
      'paragraph@2 Versión 3. Documento sintético: no describe ninguna planta real.',
      'heading1@3 1 Objeto',
      'paragraph@4 Este procedimiento describe cómo se investiga una desviación de las buenas prácticas de fabricación, desde su registro hasta la propuesta de acciones correctivas y preventivas (CAPA).',
      'paragraph@5 La investigación identifica la causa raíz con métodos estructurados y documenta la evaluación del impacto sobre la calidad del producto y la seguridad del paciente.',
      'heading1@6 2 Alcance',
      'paragraph@7 Aplica a las desviaciones de fabricación, acondicionamiento y control de calidad de medicamentos de uso humano.',
      'heading1@8 3 Responsabilidades',
      'heading2@9 3.1 Garantía de calidad',
      'paragraph@10 Clasificación: crítica, mayor o menor.\nPlazo de cierre: 30 días naturales.',
      'heading2@11 3.2 Producción',
      'paragraph@12 Producción registra la desviación el mismo día en que se detecta y conserva las muestras afectadas.',
      'row@13 Clasificación | Plazo',
      'row@14 Crítica | 15 días',
      'row@15 Mayor | 30 días',
      'heading1@16 4 Tendencias',
      'paragraph@17 El gráfico siguiente resume las desviaciones registradas por trimestre.',
      'paragraph@18 Las tendencias se revisan cada trimestre en la revisión de la calidad del producto.',
    ]);
  });

  it('reads LibreOffice’s recorded changes as accepted: the deletion out, the insertion in', async () => {
    const x = await extract(fixture('libreoffice-tracked.docx'), 'docx', 'document');
    expect(outline(x)).toContain('paragraph@7 Aplica a las desviaciones de medicamentos de uso humano.');
    expect(x.text).not.toContain('acondicionamiento');
    expect(x.text.endsWith('Texto añadido con control de cambios.')).toBe(true);
  });

  it('reads what Word writes: localized style ids, revisions, fields, hidden runs, text boxes, content controls, nested tables and a chart', async () => {
    const ns =
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
      'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:v="urn:schemas-microsoft-com:vml" ' +
      'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" mc:Ignorable="w14"';
    const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
    const p = (inner: string, pPr = '') => `<w:p w:rsidR="00B2" w14:paraId="1A2B3C4D">${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${inner}</w:p>`;
    const box = p(run('Cuadro de texto'));
    const body = [
      p(run('Objeto'), '<w:pStyle w:val="Ttulo1"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs>'),
      p(`${run('La desviación ')}<w:del w:id="1" w:author="QA"><w:r><w:delText>no </w:delText></w:r></w:del><w:ins w:id="2" w:author="QA">${run('sí ')}</w:ins>${run('afecta al lote')}<w:r><w:tab/><w:t>L-2026-041.</w:t></w:r>`),
      p(`<w:moveFrom w:id="3" w:author="QA">${run('Texto movido.')}</w:moveFrom>`),
      p(
        `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> REF _Ref1 \\h </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run('Tabla 1')}<w:r><w:fldChar w:fldCharType="end"/></w:r>${run(' resume los plazos.')}<w:r><w:rPr><w:vanish/></w:rPr><w:t>oculto</w:t></w:r>`,
      ),
      p(
        `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:txbx><w:txbxContent>${box}</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>${box}</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`,
      ),
      p(run('Alcance'), '<w:outlineLvl w:val="1"/>'),
      `<w:sdt><w:sdtPr><w:alias w:val="Código"/><w:placeholder><w:docPart w:val="X"/></w:placeholder></w:sdtPr><w:sdtContent>${p(run('PNT-QA-014'))}</w:sdtContent></w:sdt>`,
      p(`<w:hyperlink r:id="rId9">${run('Anexo 1')}</w:hyperlink>`),
      `<w:tbl><w:tblPr/><w:tr><w:tc>${p(run('Clasificación'))}</w:tc><w:tc>${p(run('Plazo'))}</w:tc></w:tr><w:tr><w:tc>${p(run('Crítica'))}</w:tc><w:tc>${p(run('15 días'))}<w:tbl><w:tr><w:tc>${p(run('ampliable'))}</w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>`,
      p(run('Resultados'), '<w:pStyle w:val="MiTitulo"/>'),
      p(`<w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rId5"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`),
      '<w:sectPr/>',
    ].join('');
    const docx = wordDocx({
      body,
      namespaces: ns,
      styles: paragraphStyle('Normal', 'Normal') + paragraphStyle('Ttulo1', 'heading 1') + paragraphStyle('MiTitulo', 'Mi título', { basedOn: 'Ttulo1' }),
      extra: [
        { name: 'word/charts/chart1.xml', data: '<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart/></c:chartSpace>' },
        { name: 'word/embeddings/Microsoft_Excel_Worksheet.xlsx', data: embeddedWorkbook() },
      ],
    });
    const x = await extract(docx, 'docx', 'document');
    expect(outline(x)).toEqual([
      'heading1@1 Objeto',
      'paragraph@2 La desviación sí afecta al lote L-2026-041.',
      'paragraph@3 Tabla 1 resume los plazos.',
      'paragraph@4 Cuadro de texto',
      'heading2@5 Alcance',
      'paragraph@6 PNT-QA-014',
      'paragraph@7 Anexo 1',
      'row@8 Clasificación | Plazo',
      'row@9 Crítica | 15 días ampliable',
      'heading1@10 Resultados',
    ]);
  });

  it('keeps an empty cell’s place in its row, and leaves out only rows with nothing at all', async () => {
    const cell = (text: string) => `<w:tc><w:p>${text ? `<w:r><w:t>${text}</w:t></w:r>` : ''}</w:p></w:tc>`;
    const row = (...cells: string[]) => `<w:tr>${cells.map(cell).join('')}</w:tr>`;
    const body = `<w:tbl>${row('Lote', 'Motivo', 'Plazo')}${row('Lote', '', '15 días')}${row('', '', '')}${row('', 'Sin lote', '')}</w:tbl><w:sectPr/>`;
    const x = await extract(wordDocx({ body }), 'docx', 'document');
    expect(outline(x)).toEqual(['row@1 Lote | Motivo | Plazo', 'row@2 Lote | | 15 días', 'row@3 | Sin lote |']);
  });

  it('reads what Google Docs writes: Title and heading styles, heading bookmarks', async () => {
    const run = (text: string) => `<w:r><w:rPr><w:rtl w:val="0"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
    const heading = (style: string, id: string, text: string) =>
      `<w:p><w:pPr><w:pStyle w:val="${style}"/><w:keepNext w:val="0"/><w:spacing w:after="80"/></w:pPr><w:bookmarkStart w:colFirst="0" w:colLast="0" w:name="_heading=h.${id}" w:id="0"/><w:bookmarkEnd w:id="0"/>${run(text)}</w:p>`;
    const body =
      heading('Title', 'gjdgxs', 'Informe de investigación') +
      heading('Heading1', '30j0zll', 'Descripción') +
      `<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>${run('Temperatura de 9 °C en la cámara 3.')}</w:p>` +
      heading('Heading2', '1fob9te', 'Impacto') +
      `<w:p><w:pPr><w:spacing w:after="0"/><w:rPr/></w:pPr>${run('Sin impacto en el lote.')}</w:p>` +
      '<w:sectPr><w:pgSz w:h="16834" w:w="11909" w:orient="portrait"/></w:sectPr>';
    const styles = paragraphStyle('Normal', 'normal') + paragraphStyle('Heading1', 'heading 1') + paragraphStyle('Heading2', 'heading 2') + paragraphStyle('Title', 'Title');
    const x = await extract(wordDocx({ body, styles }), 'docx', 'document');
    expect(outline(x)).toEqual(['heading1@1 Informe de investigación', 'heading1@2 Descripción', 'paragraph@3 Temperatura de 9 °C en la cámara 3.', 'heading2@4 Impacto', 'paragraph@5 Sin impacto en el lote.']);
  });

  it('says a DOCX with no text needs OCR, and refuses one it cannot read', async () => {
    expect((await extract(wordDocx({ body: '<w:p/><w:sectPr/>' }), 'docx', 'document')).status).toBe('requires_ocr');
    expect(await refusal(extract(wordDocx({ body: '<w:p><w:r><w:t>sin cerrar</w:r></w:p>' }), 'docx', 'document'))).toBe('docx_unreadable');
    expect(await refusal(extract(Buffer.from('PK\x03\x04 not a zip'), 'docx', 'document'))).toBe('docx_unreadable');
  });
});

describe('TXT', () => {
  it('splits blocks at blank lines, numbers them and takes numbered one-line blocks as headings', async () => {
    const txt = Buffer.from('\ufeff1 Objeto\r\n\r\nPrimera línea\r\nsegunda línea\r\n\r\n\r\n1.2 Alcance\n\nTexto   con\tespacios.\n', 'utf8');
    const x = await extract(txt, 'txt', 'document');
    expect(x.text).toBe('1 Objeto\n\nPrimera línea\nsegunda línea\n\n1.2 Alcance\n\nTexto con espacios.');
    expect(outline(x)).toEqual(['heading1@1 1 Objeto', 'paragraph@2 Primera línea\nsegunda línea', 'heading2@3 1.2 Alcance', 'paragraph@4 Texto con espacios.']);
  });

  it('leaves out characters nobody sees, tags that hide a sentence included, and marks private ones as unreadable', async () => {
    const hidden = Array.from('Sin hallazgos', (c) => String.fromCodePoint(0xe0000 + (c.codePointAt(0) as number))).join('');
    const x = await extract(Buffer.from(`Lote${hidden} L\u202e-04\u20661\ufe0f, ca\u0301\u200bmara \ue123.`), 'txt', 'document');
    expect(x.text).toBe('Lote L-041, cámara \ufffd.');
  });

  it('refuses a document past the character cap instead of cutting it', async () => {
    const txt = Buffer.from(`${'palabra '.repeat(MAX_CHARS / 8)}\n\nmás`, 'utf8');
    expect(await refusal(extract(txt, 'txt', 'document'))).toBe('extraction_limits');
  });

  it('says a text without words needs OCR, as any document without text', async () => {
    expect((await extract(Buffer.from(' \n\n \n'), 'txt', 'document')).status).toBe('requires_ocr');
  });
});