import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { buildZip, type ZipEntry } from './zip.ts';

// Synthetic documents for the tests: the smallest files each check accepts or refuses. No real
// customer document is ever a fixture.

/**
 * A one-page PDF whose catalog carries `catalogExtra`, plus `objects` (bodies of objects 5, 6, …)
 * and `trailerExtra`. Offsets in the xref are approximate: the checks read bytes, not the xref.
 */
export function pdf({ catalogExtra = '', objects = [], trailerExtra = '' }: { catalogExtra?: string; objects?: (string | Buffer)[]; trailerExtra?: string } = {}): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const body = [
    `<< /Type /Catalog /Pages 2 0 R ${catalogExtra}>>`,
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>',
  ];
  const content = 'BT /F1 12 Tf 72 720 Td (Desviacion 2026-041) Tj ET';
  parts.push(...body.map((b, i) => Buffer.from(`${i + 1} 0 obj\n${b}\nendobj\n`, 'latin1')));
  parts.push(Buffer.from(`4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`, 'latin1'));
  objects.forEach((o, i) => parts.push(Buffer.from(`${i + 5} 0 obj\n`, 'latin1'), Buffer.isBuffer(o) ? o : Buffer.from(o, 'latin1'), Buffer.from('\nendobj\n', 'latin1')));
  parts.push(Buffer.from(`xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size ${5 + objects.length} /Root 1 0 R ${trailerExtra}>>\nstartxref\n0\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

/** RC4, for the empty-password fixture: OpenSSL 3 no longer offers it. */
function rc4(key: Buffer, data: Buffer): Buffer {
  const S = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + (S[i] as number) + (key[i % key.length] as number)) & 255;
    [S[i], S[j]] = [S[j] as number, S[i] as number];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + (S[i] as number)) & 255;
    [S[i], S[j]] = [S[j] as number, S[i] as number];
    out[n] = (data[n] as number) ^ (S[((S[i] as number) + (S[j] as number)) & 255] as number);
  }
  return out;
}

const PAD = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');

/**
 * A PDF encrypted with the standard handler (RC4 40-bit, revision 2) and an empty user password, its
 * /U computed as ISO 32000-1 algorithms 2 and 4 require: readers, and clamd, open it without asking
 * for anything, so antimalware alone lets it through (decision 0014).
 */
export function emptyPasswordPdf(): Buffer {
  const owner = Buffer.alloc(32, 0x4f);
  const id = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const p = Buffer.alloc(4);
  p.writeInt32LE(-4);
  const key = createHash('md5').update(Buffer.concat([PAD, owner, p, id])).digest().subarray(0, 5);
  const user = rc4(key, PAD);
  return pdf({
    objects: [`<< /Filter /Standard /V 1 /R 2 /O <${owner.toString('hex')}> /U <${user.toString('hex')}> /P -4 >>`],
    trailerExtra: `/Encrypt 5 0 R /ID [<${id.toString('hex')}> <${id.toString('hex')}>] `,
  });
}

/** An object stream holding `inner` (object bodies), deflated, as Acrobat and Word write them. */
export function objectStream(inner: string, dictExtra = ''): Buffer {
  const data = deflateSync(Buffer.from(`10 0 ${inner}`, 'latin1'));
  return Buffer.concat([
    Buffer.from(`<< /Type /ObjStm /N 1 /First 5 /Filter /FlateDecode /Length ${data.length} ${dictExtra}>>\nstream\n`, 'latin1'),
    data,
    Buffer.from('\nendstream', 'latin1'),
  ]);
}

const CONTENT_TYPES = (part: string, main = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml') =>
  `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/${part}" ContentType="${main}"/></Types>`;
const RELS = (part: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${part}"/></Relationships>`;
/** A WordprocessingML part whose root element is `root` (`document`, `hdr`…). */
export const wordml = (root: string, inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><w:${root} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${inner}</w:${root}>`;
const BODY = '<w:p><w:r><w:t>Desviación 2026-041: temperatura fuera de rango.</w:t></w:r></w:p>';
/** An OLE2 header: what vbaProject.bin and embedded objects start with. */
export const OLE2 = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504)]);

/**
 * A minimal DOCX; `extra` adds parts, `main` (the main part's content type), `mainPart` (its name),
 * `documentBody`, `documentRels` and `rootRels` change the defaults.
 */
export function docx({ extra = [], main, mainPart = 'word/document.xml', documentBody = BODY, documentRels, rootRels }: { extra?: ZipEntry[]; main?: string; mainPart?: string; documentBody?: string; documentRels?: string; rootRels?: string } = {}): Buffer {
  return buildZip([
    { name: '[Content_Types].xml', data: CONTENT_TYPES(mainPart, main) },
    { name: '_rels/.rels', data: rootRels ?? RELS(mainPart) },
    { name: mainPart, data: wordml('document', `<w:body>${documentBody}</w:body>`) },
    ...(documentRels ? [{ name: mainPart.replace(/([^/]*)$/, '_rels/$1.rels'), data: documentRels }] : []),
    ...extra,
  ]);
}

/** A .rels part holding the given relationships. */
export const rels = (relationship: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship}</Relationships>`;
