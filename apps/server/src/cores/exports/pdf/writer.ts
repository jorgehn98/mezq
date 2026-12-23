import { createHash } from 'node:crypto';
import { storedFlate } from './flate.ts';
import { subsetTrueType } from './subset.ts';
import type { SymbolUse } from './symbols.ts';
import type { FontUse } from './text.ts';
import { xmpPacket, type XmpFields } from './xmp.ts';

// The PDF file (EXP-D1, EXP-D3): PDF 1.7, objects numbered in a fixed order, a classic xref table,
// FlateDecode streams of stored blocks written by hand (flate.ts; the XMP aside, which stays
// readable), and /ID from the report's content hash. Built to meet PDF/A-2u
// (embedded subset fonts and Type 3 symbols, both with ToUnicode, XMP in sync with /Info, an sRGB
// OutputIntent, DeviceRGB only, no encryption, JavaScript, attachments, transparency or actions) but it does not declare it: PDFA_DECLARED (xmp.ts) is false until
// veraPDF validates it in E7, and declaring it changes the bytes and the template version.

export const A4: { width: number; height: number } = { width: 595.28, height: 841.89 };

export type PdfDocument = {
  /** Each page's content stream, drawn with `fonts`. */
  pages: string[];
  /** The fonts, in a fixed order; only the ones used are embedded. */
  fonts: FontUse[];
  /** Form XObjects every page may show by name (`/Wm Do`): drawn once, reused on each page. */
  forms: { name: string; bbox: readonly [number, number, number, number]; content: string }[];
  /** The sRGB profile of the OutputIntent. */
  icc: Uint8Array;
  /** 32 hex digits: both entries of /ID. */
  id: string;
} & XmpFields;

/** A number as PDF writes it: at most `digits` decimals (three by default), no exponent, no trailing zeros, never -0. */
export const num = (n: number, digits = 3): string => {
  if (!Number.isFinite(n)) throw new Error('pdf: a number that is not finite');
  const fixed = n.toFixed(digits).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
};

/** A text string as UTF-16BE hex with its byte order mark: no character can end it or escape. */
export const textString = (text: string): string => {
  let hex = 'FEFF';
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return `<${hex}>`;
};

/** An instant (`2026-12-18T14:03:07.000Z`) as a PDF date, to the second. */
const pdfDate = (instant: string) => `(D:${instant.slice(0, 19).replace(/[-:T]/g, '')}+00'00')`;

export function writePdf(doc: PdfDocument): Uint8Array {
  if (!/^[0-9a-f]{32}$/.test(doc.id)) throw new Error('pdf: the document id is not 16 bytes of hex');
  const objects: Buffer[] = [];
  const add = (body: string | Buffer) => {
    objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
    return objects.length;
  };
  const stream = (dict: string, data: Uint8Array, compress = true) => {
    const body = compress ? Buffer.from(storedFlate(data)) : Buffer.from(data);
    return Buffer.concat([Buffer.from(`<< ${dict}${compress ? ' /Filter /FlateDecode' : ''} /Length ${body.length} >>\nstream\n`, 'latin1'), body, Buffer.from('\nendstream', 'latin1')]);
  };

  const fonts = doc.fonts.filter((f) => f.used);
  // The symbols a font lacks and Mezq draws, one Type 3 font for each font that shows any.
  const symbols = doc.fonts.map((f) => f.symbols).filter((s) => s.shown().length > 0);
  const pageCount = doc.pages.length;
  const FIXED = 6;
  const embedded = [...fonts, ...symbols];
  const fontObjects = [...fonts.map((f) => 5 + (f.remapped ? 1 : 0)), ...symbols.map((s) => 2 + s.shown().length)];
  const firstFont = FIXED + 1;
  const fontRefs = embedded.map((_, i) => firstFont + fontObjects.slice(0, i).reduce((n, k) => n + k, 0));
  const firstForm = firstFont + fontObjects.reduce((n, k) => n + k, 0);
  const firstPage = firstForm + doc.forms.length;
  const pageRef = (i: number) => firstPage + 2 * i;

  // 1 to 6: catalog, pages, metadata, output intent, its profile, info.
  add(`<< /Type /Catalog /Pages 2 0 R /Metadata 3 0 R /OutputIntents [4 0 R] /Lang ${textString(doc.language)} /ViewerPreferences << /DisplayDocTitle true >> >>`);
  add(`<< /Type /Pages /Kids [${doc.pages.map((_, i) => `${pageRef(i)} 0 R`).join(' ')}] /Count ${pageCount} >>`);
  add(stream('/Type /Metadata /Subtype /XML', Buffer.from(xmpPacket(doc), 'utf8'), false));
  add('<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB IEC61966-2.1) /Info (sRGB IEC61966-2.1) /DestOutputProfile 5 0 R >>');
  add(stream('/N 3', doc.icc));
  add(`<< /Title ${textString(doc.title)} /Producer ${textString(doc.producer)} /CreationDate ${pdfDate(doc.createdAt)} /ModDate ${pdfDate(doc.createdAt)} >>`);

  fonts.forEach((f, i) => writeFont(f, fontRefs[i] as number, add, stream));
  symbols.forEach((s, i) => writeSymbols(s, fontRefs[fonts.length + i] as number, add, stream));
  for (const form of doc.forms) add(stream(`/Type /XObject /Subtype /Form /BBox [${form.bbox.map((n) => num(n)).join(' ')}]`, Buffer.from(form.content, 'latin1')));

  const xobjects = doc.forms.length ? ` /XObject << ${doc.forms.map((form, i) => `/${form.name} ${firstForm + i} 0 R`).join(' ')} >>` : '';
  const resources = `<< /Font << ${embedded.map((f, i) => `/${f.resource} ${fontRefs[i]} 0 R`).join(' ')} >>${xobjects} >>`;
  doc.pages.forEach((content, i) => {
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(A4.width)} ${num(A4.height)}] /Resources ${resources} /Contents ${pageRef(i) + 1} 0 R >>`);
    add(stream('', Buffer.from(content, 'latin1')));
  });

  const header = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1');
  const parts: Buffer[] = [header];
  const offsets: number[] = [];
  let at = header.length;
  objects.forEach((body, i) => {
    const object = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
    offsets.push(at);
    parts.push(object);
    at += object.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f\r\n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n\r\n`)].join('');
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R /ID [<${doc.id}> <${doc.id}>] >>\nstartxref\n${at}\n%%EOF\n`, 'latin1'));
  return new Uint8Array(Buffer.concat(parts));
}

/** A Type0 font over a CIDFontType2, Identity-H, with its descriptor, subset file, ToUnicode and, when some CID is not its glyph, CIDToGIDMap. */
function writeFont(f: FontUse, first: number, add: (body: string | Buffer) => number, stream: (dict: string, data: Uint8Array) => Buffer) {
  const { font } = f;
  const cids = f.cids();
  const scale = (units: number) => Math.round((units * 1000) / font.unitsPerEm);
  const name = `${subsetTag(font.postScriptName, cids.map((c) => c.gid))}+${font.postScriptName}`;
  const [cidFont, descriptor, file, toUnicode, map] = [first + 1, first + 2, first + 3, first + 4, first + 5];

  add(`<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [${cidFont} 0 R] /ToUnicode ${toUnicode} 0 R >>`);
  add(
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptor} 0 R /DW ${scale(font.advance(0))} /W [${widths(cids.map((c) => [c.cid, scale(font.advance(c.gid))]))}] /CIDToGIDMap ${f.remapped ? `${map} 0 R` : '/Identity'} >>`,
  );
  const [x0, y0, x1, y1] = font.bbox.map(scale) as [number, number, number, number];
  add(
    `<< /Type /FontDescriptor /FontName /${name} /Flags ${32 | (font.fixedPitch ? 1 : 0)} /FontBBox [${x0} ${y0} ${x1} ${y1}] /ItalicAngle ${num(font.italicAngle)} /Ascent ${scale(font.ascent)} /Descent ${scale(font.descent)} /CapHeight ${scale(font.capHeight)} /StemV 80 /FontFile2 ${file} 0 R >>`,
  );
  const subset = subsetTrueType(font, cids.map((c) => c.gid));
  add(stream(`/Length1 ${subset.length}`, subset));
  add(stream('', Buffer.from(toUnicodeCMap(cids), 'latin1')));
  if (f.remapped) {
    const last = cids.reduce((n, c) => Math.max(n, c.cid), 0);
    const table = Buffer.alloc(2 * (last + 1));
    for (let cid = 0; cid < Math.min(font.numGlyphs, last + 1); cid++) table.writeUInt16BE(cid, 2 * cid);
    for (const c of cids) table.writeUInt16BE(c.gid, 2 * c.cid);
    add(stream('', table));
  }
}

/** The box every symbol fits in, in thousandths of the text's size. */
const SYMBOL_BOX = '-60 -240 1100 1000';

/** A Type 3 font with the symbols one font shows: each code's drawing, its width and its character. Its glyphs set no colour (`d1`): they take the text's. */
function writeSymbols(s: SymbolUse, first: number, add: (body: string | Buffer) => number, stream: (dict: string, data: Uint8Array) => Buffer) {
  const shown = s.shown();
  const name = (code: number) => `s${code}`;
  add(
    `<< /Type /Font /Subtype /Type3 /FontBBox [${SYMBOL_BOX}] /FontMatrix [0.001 0 0 0.001 0 0] /Encoding << /Type /Encoding /Differences [1 ${shown.map(({ code }) => `/${name(code)}`).join(' ')}] >> /FirstChar 1 /LastChar ${shown.length} /Widths [${shown.map(({ glyph }) => glyph.advance).join(' ')}] /CharProcs << ${shown.map(({ code }) => `/${name(code)} ${first + 1 + code} 0 R`).join(' ')} >> /Resources << >> /ToUnicode ${first + 1} 0 R >>`,
  );
  add(stream('', Buffer.from(toUnicodeCMap(shown.map(({ code, text }) => ({ cid: code, text })), 1), 'latin1')));
  for (const { glyph } of shown) add(stream('', Buffer.from(`${glyph.advance} 0 ${SYMBOL_BOX} d1\n${glyph.content}`, 'latin1')));
}

/** The /W array: runs of consecutive CIDs, each with its widths. */
function widths(entries: [cid: number, width: number][]): string {
  const out: string[] = [];
  let run: number[] = [];
  let start = -2;
  let previous = -2;
  for (const [cid, width] of entries) {
    if (cid !== previous + 1) {
      if (run.length) out.push(`${start} [${run.join(' ')}]`);
      run = [];
      start = cid;
    }
    run.push(width);
    previous = cid;
  }
  if (run.length) out.push(`${start} [${run.join(' ')}]`);
  return out.join(' ');
}

/** Six capital letters from the glyphs a subset holds (ISO 32000-1, 9.6.4): the same glyphs, the same tag. */
function subsetTag(fontName: string, gids: number[]): string {
  const digest = createHash('sha256').update(`${fontName}:${[...new Set(gids)].sort((a, b) => a - b).join(',')}`).digest();
  return [...digest.subarray(0, 6)].map((b) => String.fromCharCode(65 + (b % 26))).join('');
}

/** UTF-16BE hex of one character (a surrogate pair for one past the BMP). */
const utf16Hex = (text: string) => [...text].flatMap((c) => (c.length === 2 ? [c.charCodeAt(0), c.charCodeAt(1)] : [c.charCodeAt(0)])).map((u) => u.toString(16).toUpperCase().padStart(4, '0')).join('');

/** The character of each code, of `bytes` bytes. */
function toUnicodeCMap(cids: { cid: number; text: string }[], bytes: 1 | 2 = 2): string {
  const digits = 2 * bytes;
  const blocks: string[] = [];
  for (let i = 0; i < cids.length; i += 100) {
    const chunk = cids.slice(i, i + 100);
    blocks.push(`${chunk.length} beginbfchar\n${chunk.map((c) => `<${c.cid.toString(16).toUpperCase().padStart(digits, '0')}> <${utf16Hex(c.text)}>`).join('\n')}\nendbfchar`);
  }
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    `<${'0'.repeat(digits)}> <${'F'.repeat(digits)}>`,
    'endcodespacerange',
    ...blocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
}
