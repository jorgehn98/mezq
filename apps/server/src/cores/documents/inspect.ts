import { inflateSync } from 'node:zlib';
import type { ZipArchive } from '../../kernel/files.ts';

/**
 * The structural check of an upload (DOC-D8), after clamd and before promotion: what antimalware
 * does not judge, or misses (decision 0014: an encrypted PDF with an empty user password passes
 * clamd). Pure and synchronous; it runs inside the isolated task (inspect-task.ts). Every refusal is
 * an InspectionError whose code is stored as the version's rejection; nothing quotes the content.
 */
export class InspectionError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'InspectionError';
    this.code = code;
  }
}

// C0 controls other than tab, line feed, form feed and carriage return; and DEL.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/;

/** A TXT is UTF-8 throughout, without control characters. */
export function inspectText(bytes: Uint8Array): void {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new InspectionError('text_not_utf8');
  }
  if (CONTROL.test(text)) throw new InspectionError('text_not_utf8');
}

// ----- PDF -----

/**
 * Names that refuse a PDF wherever they appear as a name token, decoded (`/Java#53cript` is
 * `/JavaScript`). Each one is long enough that compressed or image bytes do not spell it by chance
 * (the short `/JS` key always comes with `/S /JavaScript`, which pdf.js and readers require).
 */
const REFUSED_NAMES: ReadonlyMap<string, string> = new Map([
  ['Encrypt', 'pdf_encrypted'],
  ['JavaScript', 'pdf_javascript'],
  ['Launch', 'pdf_launch'],
  ['EmbeddedFile', 'pdf_embedded_file'],
  ['EmbeddedFiles', 'pdf_embedded_file'],
  ['FileAttachment', 'pdf_embedded_file'],
  ['XFA', 'pdf_xfa'],
  ['RichMedia', 'pdf_active_content'],
  ['SubmitForm', 'pdf_active_content'],
  ['ImportData', 'pdf_active_content'],
  ['GoToE', 'pdf_active_content'],
]);

/** Most bytes one object stream may inflate to, and all of them together: the ceilings of files.ts. */
const MAX_STREAM_BYTES = 100 * 1024 * 1024;
const MAX_INFLATED_BYTES = 400 * 1024 * 1024;

/** A name token: `/` and its regular characters, up to a delimiter or white space (ISO 32000-1, 7.2.2). */
const NAME = /\/([^\0\t\n\f\r ()<>[\]{}/%]*)/g;
const decodeName = (raw: string) => raw.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** Throws with the refusal code of the first refused name in `text` (latin1, one char per byte). */
function refuseNames(text: string): void {
  for (const [, raw] of text.matchAll(NAME)) {
    const code = REFUSED_NAMES.get(decodeName(raw as string));
    if (code) throw new InspectionError(code);
  }
}

/** How far back a stream's dictionary may start; a real one is a few hundred bytes. */
const MAX_DICTIONARY = 64 * 1024;

/** The `<< … >>` that ends at `end` (exclusive), found by walking back over nested dictionaries. */
function dictionaryBefore(text: string, end: number): string | undefined {
  let depth = 0;
  for (let at = end - 2; at >= Math.max(0, end - MAX_DICTIONARY); at--) {
    if (text.startsWith('>>', at)) {
      depth++;
      at--;
    } else if (text.startsWith('<<', at)) {
      depth--;
      if (depth === 0) return text.slice(at, end);
      at--;
    }
  }
  return undefined;
}

/** The dictionary with its names decoded, so `/Fi#6Cter` reads as `/Filter`. */
const decodedNames = (dict: string) => dict.replace(NAME, (_, raw: string) => `/${decodeName(raw)}`);
const DELIMITED = '(?=[\\s/<>\\[\\]()%]|$)';

/**
 * The filters of a stream dictionary (`/Filter`, or `/F` as pdf.js also reads it): [] without one,
 * the names in order, or 'opaque' when the value is not written out as names (an indirect
 * reference, for instance), which this check cannot follow.
 */
function filtersOf(dict: string): string[] | 'opaque' {
  const key = new RegExp(`/(?:Filter|F)${DELIMITED}\\s*`).exec(dict);
  if (!key) return [];
  const rest = dict.slice(key.index + key[0].length);
  const array = /^\[([^\]]*)\]/.exec(rest);
  const value = array ? (array[1] as string) : (/^\/[^\0\t\n\f\r ()<>[\]{}/%]*/.exec(rest)?.[0] ?? '');
  const names = [...value.matchAll(NAME)].map(([, raw]) => raw as string);
  if (names.length === 0 || value.replace(NAME, '').trim() !== '') return 'opaque';
  return names;
}

/**
 * Whether a stream may hold objects: pdf.js reads objects out of any stream an xref entry points at,
 * as long as its dictionary has integer /N and /First, so those keys (or /Type /ObjStm) decide.
 */
const holdsObjects = (dict: string) => /\/Type\s*\/ObjStm(?![^\0\t\n\f\r ()<>[\]{}/%])/.test(dict) || (/\/N\s+\d/.test(dict) && /\/First\s+\d/.test(dict));

/**
 * Refuses a PDF that is encrypted (also with an empty user password, which clamd lets through), or
 * that holds JavaScript, launch actions, attachments, XFA forms or other active content. Names are
 * looked for in every byte of the file, so an object at any offset an xref may point to is covered,
 * and in the inflated content of every object stream, where compressed objects hide. An object
 * stream with any filter other than a lone FlateDecode, with decode parameters (a predictor would
 * interleave bytes between the names read here), or past the size ceilings is refused: what this
 * check cannot read whole does not pass.
 */
export function inspectPdf(bytes: Uint8Array): void {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  if (!buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new InspectionError('pdf_malformed');
  const text = buf.toString('latin1');
  refuseNames(text);
  let inflated = 0;
  // A dictionary, then white space or comments, then the keyword: as the PDF lexer reads it.
  for (const keyword of text.matchAll(/>>(?:[\0\t\n\f\r ]|%[^\r\n]*)*stream(?![A-Za-z0-9])/g)) {
    const raw = dictionaryBefore(text, keyword.index + 2);
    if (raw === undefined) throw new InspectionError('pdf_malformed');
    const dict = decodedNames(raw);
    if (!holdsObjects(dict)) continue;
    const filters = filtersOf(dict);
    // Unfiltered, its names are already among the file's bytes.
    if (filters.length === 0) continue;
    if (filters === 'opaque' || filters.length !== 1 || filters[0] !== 'FlateDecode') throw new InspectionError('pdf_unsupported_filter');
    if (new RegExp(`/(?:DecodeParms|DP)${DELIMITED}`).test(dict)) throw new InspectionError('pdf_unsupported_filter');
    let start = keyword.index + keyword[0].length;
    if (text.startsWith('\r\n', start)) start += 2;
    else if (text[start] === '\n' || text[start] === '\r') start += 1;
    // Inflation stops where the deflate data ends, whatever /Length says.
    let out: Buffer;
    try {
      out = inflateSync(buf.subarray(start), { maxOutputLength: MAX_STREAM_BYTES });
    } catch (error) {
      throw new InspectionError(error instanceof RangeError ? 'pdf_too_large' : 'pdf_malformed');
    }
    inflated += out.length;
    if (inflated > MAX_INFLATED_BYTES) throw new InspectionError('pdf_too_large');
    refuseNames(out.toString('latin1'));
  }
}
// ----- DOCX -----

const RELATIONSHIP = /<(?:[A-Za-z_][\w.-]*:)?Relationship\b([^>]*)>/g;
const attribute = (attrs: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs)?.slice(1).find((v) => v !== undefined);

/**
 * Refuses a DOCX (already verified whole by openZip) that is not a Word document, or that carries
 * macros, ActiveX controls, DDE fields or relationships to outside targets other than hyperlinks
 * (a remote template or image runs or loads something when the original is opened in Word). Charts
 * and embedded OLE objects stay allowed (decision 0014): clamd scans them whole.
 */
export function inspectDocx(archive: ZipArchive): void {
  const names = archive.entries.map((e) => e.name);
  const lower = names.map((n) => n.toLowerCase());
  if (!lower.includes('[content_types].xml') || !lower.includes('word/document.xml')) throw new InspectionError('docx_not_word');
  if (lower.some((n) => /(?:^|\/)vba(?:project\.bin|data\.xml)$/.test(n))) throw new InspectionError('docx_macros');
  const types = archive.read(names[lower.indexOf('[content_types].xml')] as string).toString('utf8');
  if (/macroenabled/i.test(types)) throw new InspectionError('docx_macros');
  if (lower.some((n) => /(?:^|\/)activex\//.test(n))) throw new InspectionError('docx_activex');
  for (const [i, name] of names.entries()) {
    const part = lower[i] as string;
    if (part.endsWith('.rels')) {
      for (const [, attrs] of archive.read(name).toString('utf8').matchAll(RELATIONSHIP)) {
        const external = attribute(attrs as string, 'TargetMode')?.trim() === 'External';
        if (external && !/\/hyperlink$/.test(attribute(attrs as string, 'Type')?.trim() ?? '')) throw new InspectionError('docx_external_link');
      }
    } else if (part.startsWith('word/') && part.endsWith('.xml')) {
      // A DDE field runs a program when Word updates it.
      const xml = archive.read(name).toString('utf8');
      if (/<(?:\w+:)?instrText\b[^>]*>[^<]*\bDDE(?:AUTO)?\b/i.test(xml) || /\sw?:?instr\s*=\s*["'][^"']*\bDDE(?:AUTO)?\b/i.test(xml)) {
        throw new InspectionError('docx_dde');
      }
    }
  }
}