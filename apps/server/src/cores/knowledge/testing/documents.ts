import { constants, deflateRawSync } from 'node:zlib';
import { buildZip, type ZipEntry } from '../../../kernel/testing/zip.ts';

// Synthetic documents for the knowledge tests, built by hand where no tool on the machine writes
// them: PDFs with a given text, hostile PDFs, and DOCX parts as Word and Google Docs lay them out.
// The LibreOffice and Ghostscript fixtures live in ./fixtures, with the scripts that made them.

const escape = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`);

/** A PDF object: its body, and its stream data when it has one. */
type PdfObject = { body: string; stream?: Buffer };

/** A PDF with exact offsets from objects 1..n (object 1 is the catalog), as pdf.js reads it without repairs. */
function pdfOf(objects: PdfObject[]): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = parts[0]?.length as number;
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(offset);
    const head = Buffer.from(`${i + 1} 0 obj\n${object.body}\n`, 'latin1');
    const piece = object.stream
      ? Buffer.concat([head, Buffer.from('stream\n', 'latin1'), object.stream, Buffer.from('\nendstream\nendobj\n', 'latin1')])
      : Buffer.concat([head, Buffer.from('endobj\n', 'latin1')]);
    parts.push(piece);
    offset += piece.length;
  });
  const xref = ['xref', `0 ${objects.length + 1}`, '0000000000 65535 f ', ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n `)].join('\n');
  parts.push(Buffer.from(`${xref}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

/**
 * A PDF with one page per entry, each line written in Helvetica (one of the standard fonts pdf.js
 * reads from its own files) 16 points below the last; an empty line leaves a paragraph gap.
 * `catalogExtra` and `pageExtra` add keys to the catalog and to every page.
 */
export function textPdf(pages: string[][], { catalogExtra = '', pageExtra = '' }: { catalogExtra?: string; pageExtra?: string } = {}): Buffer {
  const objects: PdfObject[] = [
    { body: `<< /Type /Catalog /Pages 2 0 R ${catalogExtra}>>` },
    { body: `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] /Count ${pages.length} >>` },
    { body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' },
  ];
  pages.forEach((lines, i) => {
    let y = 780;
    const ops = lines.map((line) => {
      const op = line === '' ? '' : `BT /F1 11 Tf 72 ${y} Td (${escape(line)}) Tj ET\n`;
      y -= 16;
      return op;
    });
    const content = Buffer.from(ops.join(''), 'latin1');
    objects.push({ body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R ${pageExtra}>>` });
    objects.push({ body: `<< /Length ${content.length} >>`, stream: content });
  });
  return pdfOf(objects);
}

/**
 * A one-page PDF whose content stream inflates to `mebibytes` MiB of spaces before its one line of
 * text: a few MB on disk that a reader must hold whole in memory. Each MiB is the same deflate
 * block, flushed so the next one repeats it, so building it costs nothing.
 */
export function inflationBombPdf(mebibytes: number): Buffer {
  const block = deflateRawSync(Buffer.alloc(1024 * 1024, 0x20), { finishFlush: constants.Z_FULL_FLUSH });
  const tail = deflateRawSync(Buffer.from(' BT /F1 11 Tf 72 700 Td (late) Tj ET', 'latin1'));
  const stream = Buffer.concat([Buffer.from([0x78, 0x9c]), ...Array.from({ length: mebibytes }, () => block), tail, Buffer.alloc(4)]);
  return pdfOf([
    { body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { body: '<< /Type /Pages /Kids [4 0 R] /Count 1 >>' },
    { body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    { body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>' },
    { body: `<< /Length ${stream.length} /Filter /FlateDecode >>`, stream },
  ]);
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>';
const RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';

/** A DOCX with the given body and styles (inner XML of w:body and w:styles) and extra parts. */
export function wordDocx({ body, styles = '', extra = [], namespaces = '' }: { body: string; styles?: string; extra?: ZipEntry[]; namespaces?: string }): Buffer {
  return buildZip([
    { name: '[Content_Types].xml', data: CONTENT_TYPES },
    { name: '_rels/.rels', data: RELS },
    { name: 'word/document.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<w:document xmlns:w="${W}" ${namespaces}><w:body>${body}</w:body></w:document>` },
    { name: 'word/styles.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<w:styles xmlns:w="${W}">${styles}</w:styles>` },
    ...extra,
  ]);
}

/** A paragraph style: `w:styleId`, the built-in `w:name`, and optional `w:basedOn` and `w:outlineLvl`. */
export const paragraphStyle = (id: string, name: string, { basedOn, outline }: { basedOn?: string; outline?: number } = {}) =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${basedOn ? `<w:basedOn w:val="${basedOn}"/>` : ''}${
    outline === undefined ? '' : `<w:pPr><w:outlineLvl w:val="${outline}"/></w:pPr>`
  }</w:style>`;

/** A chart's embedded workbook: an XLSX nested in the DOCX, as Word stores a chart's data. */
export const embeddedWorkbook = () =>
  buildZip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>' },
  ]);