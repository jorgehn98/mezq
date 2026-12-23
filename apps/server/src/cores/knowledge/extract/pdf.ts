import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { fieldsOf, placeFields, type Annotation } from './pdf-fields.ts';
import { linesOf, textOf, type Draft, type Viewport } from './pdf-lines.ts';
import { clean, ExtractionError, headingLevel, lineKey, MAX_CHARS, MAX_PAGES, TextBuilder, type AnchorProfile, type Extraction, type Page } from './text.ts';

/**
 * The PDF reader (KNW-D2), with pdf.js and nothing from the network: fonts and character maps come
 * from the package's own files, and font faces, XFA and image decoders are off. pdf.js 6 builds no
 * code from a file's fonts or functions (its `isEvalSupported` option is gone with that code), and the
 * child process refuses code generation from strings anyway. It runs only in runInProcess(), under a
 * memory ceiling, because pdf.js inflates streams outside the JavaScript heap.
 *
 * Text comes page by page in reading order as pdf.js lays it out, placed on the page as it is shown
 * (its /Rotate applied), with exponents on their line (pdf-lines.ts) and the values of form fields and
 * FreeText notes with their labels (pdf-fields.ts). Lines repeated in the top or bottom tenth of most pages (running headers and
 * footers, page numbers) are left out of the canonical text, unless they are headings. Headings are
 * the document's bookmarks when any of them is a line of the text, else lines numbered as the anchor
 * profile says. Each page records its printed label (PageLabels) and its span of the text. A page left
 * with no printed line once its running header and footer are gone counts as a page without text.
 */

const pdfjsRoot = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const LOCAL_FILES = {
  cMapUrl: `${join(pdfjsRoot, 'cmaps')}/`,
  cMapPacked: true,
  standardFontDataUrl: `${join(pdfjsRoot, 'standard_fonts')}/`,
  wasmUrl: `${join(pdfjsRoot, 'wasm')}/`,
};

/** A line as the page is shown: `y` is its baseline from the top of the rotated page, growing downwards. */
interface Line {
  text: string;
  y: number;
  height: number;
  /** What is printed of it on the page, without what was filled in over it ('' when nothing is). */
  printed: string;
  /** What was filled in over it, '' when nothing was. */
  filled: string;
  /** A value whose label is not certain: a paragraph of its own. */
  own: boolean;
}

function lineOf({ pieces, y, height }: Draft, own: boolean): Line {
  const text = clean(textOf(pieces));
  const values = pieces.filter((piece) => piece.filled);
  if (values.length === 0) return { text, y, height, printed: text, filled: '', own };
  return { text, y, height, printed: clean(textOf(pieces.filter((piece) => !piece.filled))), filled: clean(values.map((v) => v.text).join('\n')), own };
}

/** A page's lines and its height, as shown. */
interface PageLines {
  lines: Line[];
  height: number;
}

/** The share of the page's height, at the top and at the bottom, where running headers and footers live. */
const MARGIN = 0.1;
const inMargin = (line: Line, page: PageLines) => line.y <= page.height * MARGIN || line.y >= page.height * (1 - MARGIN);

/** A Bates number: a short prefix of letters and at least four digits, alone on its line. */
const BATES = /^(\p{L}{1,12}[-_ ]?)(\d{4,12})$/u;

/**
 * The Bates series of a document (KNW-D2): in the margins, a prefix and digit count whose number grows
 * by one a page, on most pages. Only those are pagination; «Lote 1234» on
 * one page and «Lote 8654», «Lote 3290» on the next are text, kept.
 */
function batesSeries(pages: readonly PageLines[]): Set<string> {
  const seen = new Map<string, { page: number; value: number }[]>();
  pages.forEach((page, index) => {
    for (const line of page.lines) {
      const match = inMargin(line, page) ? BATES.exec(lineKey(line.printed)) : null;
      if (!match) continue;
      const series = `${match[1] as string}#${(match[2] as string).length}`;
      seen.set(series, [...(seen.get(series) ?? []), { page: index, value: Number(match[2]) }]);
    }
  });
  const threshold = Math.max(3, Math.ceil(pages.length * 0.6));
  const series = new Set<string>();
  for (const [key, marks] of seen) {
    // One mark a page, growing by exactly as many pages as it moves on (a Bates number is +1 a page).
    const ordered = marks.every((m, i) => {
      const before = marks[i - 1];
      return before === undefined || (m.page > before.page && m.value - before.value === m.page - before.page);
    });
    if (marks.length >= threshold && ordered) series.add(key);
  }
  return series;
}

/**
 * A line as running headers and footers are compared: its words, with the numbers of pagination
 * alone ignored (a line that is only a page number, `3/10` or `- 3 -`, a number of the document's
 * Bates series, and `Página 3 de 10` or `Page 3 of 10` anywhere in it). Every other figure counts:
 * «Temperatura: 4 °C» and «9 °C» differ, and so do «Lote 1234» and «Lote 8654».
 */
function runningKey(text: string, bates: ReadonlySet<string>): string {
  const key = lineKey(text);
  if (/^(?:[-–—]\s*)?\d{1,4}(?:\s*\/\s*\d{1,4})?(?:\s*[-–—])?$/u.test(key)) return key.replace(/\d+/g, '#');
  const match = BATES.exec(key);
  if (match && bates.has(`${match[1] as string}#${(match[2] as string).length}`)) return key.replace(/\d+/g, '#');
  return key.replace(/\b(?:p[áa]gina|p[áa]g\.|page)\s*\d{1,4}(?:\s*(?:de|of|\/)\s*\d{1,4})?/giu, (m) => m.replace(/\d+/g, '#'));
}

/** Keys of the lines in the margins of most pages (three pages or more, and at least three of them). */
function runningLines(pages: readonly PageLines[], bates: ReadonlySet<string>): Set<string> {
  if (pages.length < 3) return new Set();
  const counts = new Map<string, number>();
  for (const page of pages) {
    const keys = new Set(page.lines.filter((l) => l.printed !== '' && inMargin(l, page)).map((l) => runningKey(l.printed, bates)));
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.6));
  return new Set([...counts].filter(([, n]) => n >= threshold).map(([key]) => key));
}

/** A bookmark's title: its depth (1 is the top) and its page, undefined when several have it or it is not known. */
interface Title {
  depth: number;
  page?: number;
}

/** The page (1-based) a bookmark's destination is on. */
async function pageOf(doc: PDFDocumentProxy, dest: unknown): Promise<number | undefined> {
  try {
    const explicit: unknown = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
    const target: unknown = Array.isArray(explicit) ? explicit[0] : undefined;
    if (typeof target === 'number') return target + 1;
    return typeof target === 'object' && target !== null ? (await doc.getPageIndex(target as Parameters<PDFDocumentProxy['getPageIndex']>[0])) + 1 : undefined;
  } catch {
    // A destination to nowhere.
    return undefined;
  }
}

/** Titles of the bookmarks, by key. */
async function bookmarks(doc: PDFDocumentProxy): Promise<Map<string, Title>> {
  const titles = new Map<string, Title>();
  type Item = { title: string; dest: unknown; items: Item[] };
  const walk = async (items: readonly Item[] | null, depth: number) => {
    for (const item of items ?? []) {
      const key = lineKey(item.title);
      const known = titles.get(key);
      if (known) known.page = undefined;
      else titles.set(key, { depth, page: await pageOf(doc, item.dest) });
      if (depth < 6) await walk(item.items, depth + 1);
    }
  };
  await walk((await doc.getOutline()), 1);
  return titles;
}

/**
 * The second structural layer (DOC-D8 refused these at the scan from the bytes; here pdf.js says it
 * from the structure it reads): encryption, XFA, attachments, document JavaScript, and annotations
 * that attach files or run actions, and page actions.
 */
async function refuseActiveContent(doc: PDFDocumentProxy): Promise<void> {
  const { info } = (await doc.getMetadata()) as { info: { EncryptFilterName?: string | null; IsXFAPresent?: boolean } };
  if (info.EncryptFilterName) throw new ExtractionError('pdf_encrypted');
  if (info.IsXFAPresent) throw new ExtractionError('pdf_xfa');
  if (await doc.getAttachments()) throw new ExtractionError('pdf_embedded_file');
  if (await doc.getJSActions()) throw new ExtractionError('pdf_javascript');
}

/** The page's annotations, once none of them attaches a file or runs an action. */
async function inertAnnotations(page: { getAnnotations(): Promise<unknown[]>; getJSActions(): Promise<unknown> }): Promise<Annotation[]> {
  if (await page.getJSActions()) throw new ExtractionError('pdf_javascript');
  const annotations = (await page.getAnnotations()) as Annotation[];
  for (const { subtype, actions } of annotations) {
    if (subtype === 'FileAttachment') throw new ExtractionError('pdf_embedded_file');
    if (actions && Object.keys(actions).length > 0) throw new ExtractionError('pdf_javascript');
  }
  return annotations;
}

/** A word cut at the end of a line, with its hyphen, and the start of a line that may go on with it. */
const CUT_WORD = /(\p{L}[\p{L}\p{M}]*(?:[-‐]\p{L}[\p{L}\p{M}]*)*)[-‐]$/u;
const REST = /^\p{Ll}[\p{L}\p{M}]*(?:[-‐]\p{L}[\p{L}\p{M}]*)*/u;
/** Between «pre-» and «post-» the hyphen is suspended: the word after it is not the rest of the first. */
const CONJUNCTION = /^(?:y|e|o|u|ni|and|or|nor)$/u;
const WORDS = /\p{L}[\p{L}\p{M}]*(?:[-‐]\p{L}[\p{L}\p{M}]*)*/gu;

/**
 * Joins the lines of a paragraph with a space (those of a form, one under the other), or without one after a word cut by a hyphen (KNW-D2).
 * The hyphen goes only when the document writes the whole word elsewhere without it and never with
 * it: «investi-gación» becomes «investigación» there, and «risk-based» stays.
 */
function joinLines(lines: readonly Line[], words: () => ReadonlySet<string>): string {
  const joined: string[] = [];
  for (const [i, { text: line, filled }] of lines.entries()) {
    const before = joined.at(-1);
    // The end of the line is enough: no word is longer.
    const cut = before === undefined ? undefined : CUT_WORD.exec(before.slice(-100))?.[1]?.toLowerCase().replaceAll('‐', '-');
    const rest = REST.exec(line)?.[0].toLowerCase().replaceAll('‐', '-');
    if (before === undefined) joined.push(line);
    // A value and the text of another line are not one sentence, nor one figure.
    else if (filled !== '' || lines[i - 1]?.filled !== '') joined.push('\n', line);
    else if (cut === undefined || rest === undefined) joined.push(' ', line);
    else if (words().has(cut + rest) && !words().has(`${cut}-${rest}`)) joined.splice(-1, 1, before.slice(0, -1), line);
    else if (CONJUNCTION.test(rest)) joined.push(' ', line);
    else joined.push(line);
  }
  return joined.join('');
}

/** Reads a PDF into the canonical text with its page anchors. */
export async function extractPdf(bytes: Uint8Array, profile: AnchorProfile): Promise<Extraction> {
  const loading = getDocument({
      // A plain view: pdf.js refuses a Buffer.
      data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      ...LOCAL_FILES,
      disableFontFace: true,
      useSystemFonts: false,
      useWorkerFetch: false,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
      enableXfa: false,
      verbosity: 0,
    });
  let doc: PDFDocumentProxy;
  try {
    doc = await loading.promise;
  } catch (error) {
    await loading.destroy();
    throw new ExtractionError((error as { name?: string }).name === 'PasswordException' ? 'pdf_encrypted' : 'pdf_unreadable');
  }
  try {
    if (doc.numPages > MAX_PAGES) throw new ExtractionError('extraction_limits');
    await refuseActiveContent(doc);
    const labels = await doc.getPageLabels();
    const titles = await bookmarks(doc);

    const layers = await doc.getOptionalContentConfig();
    const read: { drafts: Draft[]; annotations: Annotation[]; viewport: Viewport }[] = [];
    let characters = 0;
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number);
      const annotations = await inertAnnotations(page);
      const viewport = page.getViewport({ scale: 1 });
      const drafts = linesOf((await page.getTextContent()).items, viewport);
      page.cleanup();
      characters += drafts.reduce((n, { pieces }) => n + pieces.reduce((m, piece) => m + piece.text.length, 0), 0);
      // The canonical text's cap, checked as pages arrive so a huge document stops early.
      if (characters > MAX_CHARS) throw new ExtractionError('extraction_limits');
      read.push({ drafts, annotations, viewport });
    }
    // pdf.js took the bytes for itself: it gives them back.
    const file = read.some(({ annotations }) => annotations.some((a) => a.subtype === 'Widget')) ? Buffer.from(await doc.getData()) : Buffer.alloc(0);
    const fields = fieldsOf(read, file, (layer) => layers.isVisible(layer) as boolean);
    const pageLines: PageLines[] = read.map(({ drafts, viewport }, index) => {
      const own = placeFields(drafts, fields[index] ?? []);
      return { lines: drafts.map((draft) => lineOf(draft, own.has(draft))).filter((line) => line.text !== ''), height: viewport.height };
    });

    // Bookmarks that name no line of the text (a file's name, titles without their number) tell no heading.
    const bookmarked = pageLines.some((page) => page.lines.some((line) => titles.has(lineKey(line.text))));
    // A line somebody filled in is a form's label and its value, never a heading.
    const headingOf = (line: Line) => (line.filled !== '' ? undefined : bookmarked ? titles.get(lineKey(line.text))?.depth : headingLevel(line.text, profile));
    const bates = batesSeries(pageLines);
    const running = runningLines(pageLines, bates);
    // On how many pages a margin has each bookmarked title.
    const repeated = new Map<string, number>();
    for (const page of pageLines) {
      const keys = new Set(page.lines.filter((line) => inMargin(line, page)).map((line) => lineKey(line.text)));
      for (const key of keys) if (titles.has(key)) repeated.set(key, (repeated.get(key) ?? 0) + 1);
    }
    /** Whether what is printed of a line is a running header or footer of its page. */
    const isHeader = (line: Line, page: PageLines, number: number) => {
      if (line.printed === '' || !inMargin(line, page)) return false;
      if (headingOf(line) === undefined) return running.has(runningKey(line.printed, bates));
      // A bookmarked title is one on the pages after its own, when the margins repeat it.
      const key = lineKey(line.text);
      const target = bookmarked ? titles.get(key)?.page : undefined;
      return target !== undefined && number > target && (repeated.get(key) ?? 0) > 1;
    };
    let vocabulary: Set<string> | undefined;
    const words = () => (vocabulary ??= new Set(pageLines.flatMap((page) => page.lines.flatMap((line) => line.printed.toLowerCase().replaceAll('‐', '-').match(WORDS) ?? []))));
    // Counted on what is left: a page with only its header and footer (a scan between them) has no
    // text, nor has one with only filled fields over a scan.
    const withoutText: number[] = [];
    const builder = new TextBuilder();
    const pages: Page[] = [];
    pageLines.forEach((page, index) => {
      const number = index + 1;
      // A header goes, but what somebody filled in it stays.
      const lines = page.lines.flatMap((line) => (!isHeader(line, page, number) ? [line] : line.filled === '' ? [] : [{ ...line, text: line.filled, printed: '', own: true }]));
      if (!lines.some((line) => line.printed !== '')) withoutText.push(number);
      const start = builder.text === '' ? 0 : builder.text.length + 2;
      let paragraph: Line[] = [];
      let previous: Line | undefined;
      const flush = () => {
        if (paragraph.length > 0) builder.add(joinLines(paragraph, words), { kind: 'paragraph', page: number });
        paragraph = [];
      };
      for (const line of lines) {
        const level = headingOf(line);
        if (level !== undefined) {
          flush();
          builder.add(line.text, { kind: 'heading', level, page: number, ...(bookmarked ? {} : { inferred: true }) });
          previous = undefined;
          continue;
        }
        // A gap of more than one and a half lines starts another paragraph, and so does a value on its own.
        if (line.own || previous?.own || (previous && line.y - previous.y > 1.5 * Math.max(previous.height, line.height, 1))) flush();
        paragraph.push(line);
        previous = line;
      }
      flush();
      const end = builder.text.length;
      // A label's null characters are no part of it: PostgreSQL cannot store them.
      const label = clean((labels?.[index] ?? '').replaceAll('\0', ''));
      pages.push({ number, label: label || null, start: Math.min(start, end), end });
    });

    const text = builder.text;
    const status = text === '' ? 'requires_ocr' : withoutText.length > 0 ? 'with_gaps' : 'complete';
    return { format: 'pdf', status, text, blocks: builder.blocks, pages, pagesWithoutText: withoutText };
  } finally {
    await loading.destroy();
  }
}
