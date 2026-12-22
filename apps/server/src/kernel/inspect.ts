import { inflateSync } from 'node:zlib';
import { isXml, type ZipArchive } from './files.ts';
import { IsolateError, runIsolated } from './isolate.ts';
import { relationshipsOf, wordParts, type Relationship } from './ooxml.ts';
import { attributeOf, XmlError, xmlEvents, type XmlEvent } from './xml.ts';

/**
 * The structural check of an upload (DOC-D8), after clamd and before promotion: what antimalware
 * does not judge, or misses (decision 0014: an encrypted PDF with an empty user password passes
 * clamd). The checks are pure and synchronous; structuralCheck() runs them in an isolate
 * (inspect-task.ts) for documents and corpus alike. Every refusal is an InspectionError whose code is
 * stored as the upload's rejection; nothing quotes the content.
 */
export class InspectionError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'InspectionError';
    this.code = code;
  }
}

const TASK = new URL('./inspect-task.ts', import.meta.url);
/** Refusal codes the checks throw; any other failure of the isolate is the caller's to retry. */
const REFUSAL = /^(?:pdf|docx|zip|text)_[a-z0-9_]+$/;

/**
 * Runs the structural check of `bytes` in an isolate with its own heap and deadline (the inflation
 * is synchronous, and the bytes are hostile until this says otherwise). Resolves undefined when they
 * pass, or the refusal code: the checks' own, or `inspection_limits` for a file that exhausts the
 * check's memory or time, which is refused, never let through. Any other failure of the isolate
 * throws its IsolateError, for the job to try again.
 */
export async function structuralCheck(format: 'pdf' | 'docx' | 'txt', bytes: Uint8Array, signal?: AbortSignal): Promise<string | undefined> {
  try {
    await runIsolated(TASK, { format, bytes }, { memoryMb: 256, timeoutMs: 120_000, maxInputBytes: bytes.length + 1024, maxOutputBytes: 1024 }, signal);
    return undefined;
  } catch (error) {
    if (!(error instanceof IsolateError)) throw error;
    if (REFUSAL.test(error.code)) return error.code;
    if (error.code === 'isolate_out_of_memory' || error.code === 'isolate_timeout') return 'inspection_limits';
    throw error;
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
 * `/JavaScript`). Each one is long enough that compressed or image bytes do not spell it by chance; the
 * short `/JS` key is not looked for, and its carriers are: JavaScript actions, rendition actions (which
 * need no script, so their code is the general one) and the OnInstantiate script of a 3D stream.
 */
const REFUSED_NAMES: ReadonlyMap<string, string> = new Map([
  ['Encrypt', 'pdf_encrypted'],
  ['JavaScript', 'pdf_javascript'],
  ['OnInstantiate', 'pdf_javascript'],
  ['Launch', 'pdf_launch'],
  ['EmbeddedFile', 'pdf_embedded_file'],
  ['EmbeddedFiles', 'pdf_embedded_file'],
  ['FileAttachment', 'pdf_embedded_file'],
  ['XFA', 'pdf_xfa'],
  ['RichMedia', 'pdf_active_content'],
  ['Rendition', 'pdf_active_content'],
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

const isSpace = (c: number) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
const isDelimiter = (c: number) => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
const isRegular = (c: number) => !Number.isNaN(c) && !isSpace(c) && !isDelimiter(c);

type Token = { kind: 'name' | 'word'; value: string } | { kind: '<<' | '>>' | '[' | ']' | 'string' };

/**
 * A PDF lexer over latin1 text from `at`, as ISO 32000-1 §7.2 and pdf.js read it: white space and
 * comments skipped, literal strings with nesting and escapes, hex strings, names decoded. Refuses
 * what pdf.js would not read (an unbalanced delimiter), a stream or an inline image, whose data pdf.js
 * skips wherever they are, and anything longer than `limit`.
 */
function lexer(text: string, start: number, limit: number) {
  let at = start;
  const malformed = () => new InspectionError('pdf_malformed');
  const char = (i: number) => text.charCodeAt(i);
  const space = () => {
    for (;;) {
      if (at - start > limit) throw malformed();
      if (isSpace(char(at))) at++;
      else if (char(at) === 37) while (at < text.length && char(at) !== 10 && char(at) !== 13) at++;
      else return;
    }
  };
  return {
    get at() {
      return at;
    },
    set at(value: number) {
      at = value;
    },
    space,
    next(): Token | undefined {
      space();
      if (at >= text.length) return undefined;
      const c = char(at);
      if (c === 47) {
        const from = ++at;
        while (isRegular(char(at))) at++;
        return { kind: 'name', value: decodeName(text.slice(from, at)) };
      }
      if (c === 60 && char(at + 1) === 60) return (at += 2), { kind: '<<' };
      if (c === 62 && char(at + 1) === 62) return (at += 2), { kind: '>>' };
      if (c === 60) {
        const end = text.indexOf('>', at);
        if (end < 0 || end - start > limit) throw malformed();
        return (at = end + 1), { kind: 'string' };
      }
      if (c === 40) {
        let depth = 0;
        for (; at < text.length; at++) {
          if (at - start > limit) throw malformed();
          const d = char(at);
          if (d === 92) at++;
          else if (d === 40) depth++;
          else if (d === 41 && --depth === 0) return (at += 1), { kind: 'string' };
        }
        throw malformed();
      }
      if (c === 91 || c === 93) return (at += 1), { kind: c === 91 ? '[' : ']' };
      // PostScript braces are single-character tokens, as pdf.js reads them.
      if (c === 123 || c === 125) return (at += 1), { kind: 'word', value: text[at - 1] as string };
      if (!isRegular(c)) throw malformed();
      const from = at;
      while (isRegular(char(at))) at++;
      const value = text.slice(from, at);
      if (/(?:stream|BI)$/.test(value)) throw malformed();
      return { kind: 'word', value };
    },
  };
}

/**
 * One value of a dictionary as its tokens: a name, a number, a reference `n g R`, a string, an array or
 * a dictionary. Only the first tokens are kept: enough to tell a lone name, bare or in an array.
 */
function readValue(lx: ReturnType<typeof lexer>, first: Token): Token[] {
  if (first.kind === '<<' || first.kind === '[') {
    const tokens: Token[] = [first];
    // What closes each open array and dictionary: for pdf.js a >> inside an array closes nothing.
    const open: string[] = [first.kind === '[' ? ']' : '>>'];
    while (open.length > 0) {
      const t = lx.next();
      if (!t) throw new InspectionError('pdf_malformed');
      if (t.kind === '<<' || t.kind === '[') open.push(t.kind === '[' ? ']' : '>>');
      else if ((t.kind === '>>' || t.kind === ']') && open.pop() !== t.kind) throw new InspectionError('pdf_malformed');
      if (tokens.length < 4) tokens.push(t);
    }
    return tokens;
  }
  if (first.kind === 'word' && /^\d+$/.test(first.value)) {
    // `n g R` is one value; anything else after the number is the next key.
    const mark = lx.at;
    const gen = lx.next();
    const r = gen?.kind === 'word' && /^\d+$/.test(gen.value) ? lx.next() : undefined;
    if (r?.kind === 'word' && r.value === 'R') return [first, gen as Token, r];
    lx.at = mark;
  }
  return [first];
}

/** The keys of a stream dictionary that say whether it is an object stream and how it is encoded. */
const STREAM_KEYS = new Set(['Type', 'N', 'First', 'Filter', 'F', 'DecodeParms', 'DP']);

/**
 * The dictionary of the stream object `lx` is at (right after its `obj` keyword), with the offset where
 * its data begins (undefined unless a line end follows `stream`, as it must: readers skip to the next
 * one); undefined when the object there is not a dictionary followed by `stream`. The dictionary maps
 * its STREAM_KEYS to their values' tokens, and a repeated one to none: readers differ on which counts.
 */
function streamAt(text: string, lx: ReturnType<typeof lexer>): { dict: Map<string, Token[]>; dataStart: number | undefined } | undefined {
  lx.space();
  if (!text.startsWith('<<', lx.at)) return undefined;
  lx.next();
  const dict = new Map<string, Token[]>();
  for (;;) {
    const key = lx.next();
    if (!key) throw new InspectionError('pdf_malformed');
    if (key.kind === '>>') break;
    if (key.kind !== 'name') throw new InspectionError('pdf_malformed');
    const first = lx.next();
    if (!first || first.kind === '>>') throw new InspectionError('pdf_malformed');
    const value = readValue(lx, first);
    if (STREAM_KEYS.has(key.value)) dict.set(key.value, dict.has(key.value) ? [] : value);
  }
  lx.space();
  if (!text.startsWith('stream', lx.at) || isRegular(text.charCodeAt(lx.at + 6))) return undefined;
  const end = lx.at + 6;
  const eol = text.startsWith('\r\n', end) ? 2 : text[end] === '\n' || text[end] === '\r' ? 1 : 0;
  return { dict, dataStart: eol === 0 ? undefined : end + eol };
}

const isName = (value: Token[] | undefined, name: string) => value?.length === 1 && value[0]?.kind === 'name' && value[0].value === name;

/**
 * The filters of a stream (`/Filter`, or `/F` as pdf.js also reads it): [] without one, the names in
 * order, or 'opaque' when they are not written out as names (an indirect reference), which this
 * check cannot follow, or when both keys are there, and each reader takes its own.
 */
function filtersOf(dict: Map<string, Token[]>): string[] | 'opaque' {
  if (dict.has('Filter') && dict.has('F')) return 'opaque';
  const value = dict.get('Filter') ?? dict.get('F');
  if (!value) return [];
  const names = value.filter((t) => t.kind === 'name').map((t) => (t as { value: string }).value);
  const shape = value.length === 1 ? value[0]?.kind === 'name' : value[0]?.kind === '[' && value.at(-1)?.kind === ']' && names.length === value.length - 2;
  return shape && names.length > 0 ? names : 'opaque';
}

/**
 * Refuses a PDF that is encrypted (also with an empty user password, which clamd lets through), or
 * that holds JavaScript, launch actions, attachments, XFA forms or other active content. Names are
 * looked for in every byte of the file, so an object at any offset an xref may point to is covered,
 * and in the inflated content of every object stream, where compressed objects hide. Object streams
 * are found as pdf.js reads them: from each `obj` keyword (whatever number forms come before it) a lexer
 * reads the dictionary (strings and comments included), and a stream whose dictionary has /Type
 * /ObjStm, or the /N and /First pdf.js requires, is one. A dictionary may be as long as the file, but all
 * of them together take at most twice its size: they do not overlap unless the file nests headers to
 * have the same bytes read again and again, and then it is refused. An object stream with any filter
 * other than a lone FlateDecode, with decode parameters (a predictor interleaves bytes between the
 * names read here), with filters this check cannot read, or past the size ceilings is refused: what it
 * cannot read whole does not pass.
 */
export function inspectPdf(bytes: Uint8Array): void {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  if (!buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new InspectionError('pdf_malformed');
  const text = buf.toString('latin1');
  refuseNames(text);
  let inflated = 0;
  let unread = 2 * text.length;
  for (let at = text.indexOf('obj'); at >= 0; at = text.indexOf('obj', at + 3)) {
    if (text.startsWith('end', at - 3) || isRegular(text.charCodeAt(at + 3))) continue;
    const lx = lexer(text, at + 3, unread);
    const stream = streamAt(text, lx);
    unread -= lx.at - (at + 3);
    if (!stream) continue;
    const { dict } = stream;
    if (!isName(dict.get('Type'), 'ObjStm') && !(dict.has('N') && dict.has('First'))) continue;
    const filters = filtersOf(dict);
    // Unfiltered, its names are already among the file's bytes.
    if (filters.length === 0) continue;
    if (filters === 'opaque' || filters.length !== 1 || (filters[0] !== 'FlateDecode' && filters[0] !== 'Fl')) throw new InspectionError('pdf_unsupported_filter');
    if (dict.has('DecodeParms') || dict.has('DP')) throw new InspectionError('pdf_unsupported_filter');
    if (stream.dataStart === undefined) throw new InspectionError('pdf_malformed');
    // Inflation stops where the deflate data ends, whatever /Length says.
    let out: Buffer;
    try {
      out = inflateSync(buf.subarray(stream.dataStart), { maxOutputLength: MAX_STREAM_BYTES });
    } catch (error) {
      throw new InspectionError(error instanceof RangeError ? 'pdf_too_large' : 'pdf_malformed');
    }
    inflated += out.length;
    if (inflated > MAX_INFLATED_BYTES) throw new InspectionError('pdf_too_large');
    refuseNames(out.toString('latin1'));
  }
}

// ----- DOCX -----

/** A part the tokenizer cannot read whole refuses the file. */
const unreadable = (error: unknown) => (error instanceof XmlError ? new InspectionError('docx_xml_invalid') : error);

/** The events of an XML part. */
function* partEvents(xml: string): Generator<XmlEvent> {
  try {
    yield* xmlEvents(xml);
  } catch (error) {
    throw unreadable(error);
  }
}

/** The relationships of a .rels part. */
function partRelationships(xml: string): Relationship[] {
  try {
    return relationshipsOf(xml);
  } catch (error) {
    throw unreadable(error);
  }
}

const DDE = /\bDDE(?:AUTO)?\b/i;

/** WordprocessingML in its transitional and strict namespaces; the package's content types. */
const WORDML = new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main']);
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
/** A WordprocessingML element named `local`, and the value of its WordprocessingML attribute `attr`. */
const isWord = (event: Extract<XmlEvent, { type: 'open' }>, local: string) => event.local === local && event.uri !== null && WORDML.has(event.uri);
const wordAttr = (event: Extract<XmlEvent, { type: 'open' }>, local: string) => event.attributes.find((a) => a.local === local && a.uri !== null && WORDML.has(a.uri))?.value;

/**
 * Refuses a WordprocessingML part that imports another file into the text (altChunk), or that holds a
 * DDE field, which runs a program when Word updates it. Field codes are read as Word assembles them:
 * the text of every instrText between a field's begin and its separate (or end), joined, nested fields
 * included, and each fldSimple's instr; and, in case the field markers are off, the text of all
 * instrText of the part joined too.
 */
function refuseActiveWord(xml: string): void {
  const judge = (code: string) => {
    if (DDE.test(code)) throw new InspectionError('docx_dde');
  };
  const fields: string[] = [];
  let all = '';
  let inInstr = 0;
  for (const event of partEvents(xml)) {
    if (event.type === 'open') {
      if (isWord(event, 'altChunk')) throw new InspectionError('docx_alt_chunk');
      if (isWord(event, 'fldSimple')) judge(wordAttr(event, 'instr') ?? '');
      if (isWord(event, 'fldChar')) {
        const kind = wordAttr(event, 'fldCharType');
        if (kind === 'begin') fields.push('');
        else if ((kind === 'separate' || kind === 'end') && fields.length > 0) {
          judge(fields.pop() as string);
          // A field's code ends at separate; its end then has nothing left to close.
          if (kind === 'separate') fields.push('\0');
        }
      }
      if (isWord(event, 'instrText') && !event.selfClosing) inInstr++;
    } else if (event.type === 'close') {
      // Elements close in order, so the innermost instrText open is the one closing.
      if (inInstr > 0 && /(?:^|:)instrText$/.test(event.name)) inInstr--;
    } else if (inInstr > 0) {
      all += event.text;
      const top = fields.length - 1;
      if (top >= 0 && fields[top] !== '\0') fields[top] += event.text;
    }
  }
  judge(all);
  fields.forEach(judge);
}

/** Whether an XML part is a Word document: its root element is WordprocessingML's `document`. */
function isWordDocument(xml: string): boolean {
  for (const event of partEvents(xml)) if (event.type === 'open') return isWord(event, 'document');
  return false;
}

/**
 * Refuses a DOCX (already verified whole by openZip) that is not one Word document, or that carries
 * macros, ActiveX controls, DDE fields, content imported from another file (altChunk) or relationships
 * to outside targets other than hyperlinks (a remote template or image runs or loads something when the
 * original is opened in Word). The main part is the one the package names (ooxml.ts), as readers open
 * it. Every part that is XML by its content, whatever its name, is read with the kernel's tokenizer (no
 * DOCTYPE, entities decoded, quoted attributes, any namespace prefix), and one it cannot read refuses
 * the file: what is judged is what Word reads. Charts and embedded OLE objects stay allowed (decision
 * 0014): clamd scans them whole.
 */
export function inspectDocx(archive: ZipArchive): void {
  const parts = archive.entries.map((e) => ({ name: e.name, part: e.name.toLowerCase() }));
  if (!parts.some((p) => p.part === '[content_types].xml')) throw new InspectionError('docx_not_word');
  if (parts.some((p) => /(?:^|\/)vba(?:project\.bin|data\.xml)$/.test(p.part))) throw new InspectionError('docx_macros');
  if (parts.some((p) => /(?:^|\/)activex\//.test(p.part))) throw new InspectionError('docx_activex');

  // An SVG no other kind of relationship may target is an image, which may carry a DOCTYPE.
  let svgAreImages = true;
  for (const { name } of parts.filter((p) => p.part.endsWith('.rels'))) {
    for (const { type, target, external } of partRelationships(archive.read(name).toString('utf8'))) {
      if (/\/afchunk$/i.test(type)) throw new InspectionError('docx_alt_chunk');
      if (external && !/\/hyperlink$/.test(type)) throw new InspectionError('docx_external_link');
      if (!external && !/\/image$/.test(type) && /\.svg|%/i.test(target)) svgAreImages = false;
    }
  }
  const main = wordParts(archive)?.main;
  if (main === undefined) throw new InspectionError('docx_not_word');
  for (const { name, part } of parts) {
    if (part.endsWith('.svg') && svgAreImages) continue;
    const data = archive.read(name);
    if (!/\.(?:xml|rels)$/.test(part) && part !== main && !isXml(data)) continue;
    const xml = data.toString('utf8');
    if (part === main && !isWordDocument(xml)) throw new InspectionError('docx_not_word');
    if (part === '[content_types].xml') {
      for (const event of partEvents(xml)) {
        const type = event.type === 'open' && event.uri === CONTENT_TYPES ? (attributeOf(event, null, 'ContentType') ?? '') : '';
        if (/macroenabled|vbaproject/i.test(type)) throw new InspectionError('docx_macros');
      }
    }
    refuseActiveWord(xml);
  }
}
