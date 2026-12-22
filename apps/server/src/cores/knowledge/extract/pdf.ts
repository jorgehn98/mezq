import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { symbolText } from './symbols.ts';
import { clean, ExtractionError, headingLevel, lineKey, MAX_CHARS, MAX_PAGES, superscript, TextBuilder, type AnchorProfile, type Extraction, type Page } from './text.ts';

/**
 * The PDF reader (KNW-D2), with pdf.js and nothing from the network: fonts and character maps come
 * from the package's own files, and font faces, XFA and image decoders are off. pdf.js 6 builds no
 * code from a file's fonts or functions (its `isEvalSupported` option is gone with that code), and the
 * child process refuses code generation from strings anyway. It runs only in runInProcess(), under a
 * memory ceiling, because pdf.js inflates streams outside the JavaScript heap.
 *
 * Text comes page by page in reading order as pdf.js lays it out, placed on the page as it is shown
 * (its /Rotate applied), with exponents on their line and the values of form fields and FreeText notes
 * where they are drawn. Lines repeated in the top or bottom tenth of most pages (running headers and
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
  /** Something of it is printed on the page, not only filled in or added over it. */
  printed: boolean;
  /** It holds the value of a form field or a note. */
  filled: boolean;
}

/** A line while it is put together, piece by piece from left to right. */
interface Draft extends Omit<Line, 'text'> {
  pieces: { text: string; x: number; right: number; raised: boolean }[];
}

/** The page as shown (its /Rotate applied): where a point of the page's own space lands. */
interface Viewport {
  width: number;
  height: number;
  convertToViewportPoint(x: number, y: number): number[];
}

/**
 * What tells an exponent (or an index) from the text of its line, in parts of the line's height: it
 * is clearly smaller, its baseline moves less than the next line's would, and it touches the text
 * before it. LibreOffice writes 0.58 of the size raised 0.41; Word, about 0.65 raised 0.35.
 */
const SCRIPT = { size: 0.8, shift: 0.6, raised: 0.15, gap: 0.3 };
/** A reference mark (`1`, `(a)`) that opens a line is this long at most. */
const MARK_LENGTH = 6;

/**
 * pdf.js text items to lines, in the coordinates of the page as shown: a new line at an end-of-line
 * mark or where the baseline moves, except for exponents and indexes, which stay on their line. A page
 * rotated by /Rotate reads like any other.
 */
function linesOf(items: readonly unknown[], viewport: Viewport): Draft[] {
  const lines: Draft[] = [];
  let current: Draft | undefined;
  // pdf.js marked the end of the line; an exponent may still follow it, or the text after one.
  let ended = false;
  let afterScript = false;
  for (const item of items) {
    if (typeof item !== 'object' || item === null || !('str' in item)) continue;
    const { str, transform, width, height, hasEOL } = item as { str: string; transform: number[]; width: number; height: number; hasEOL: boolean };
    const [x = 0, y = 0] = viewport.convertToViewportPoint(transform[4] ?? 0, transform[5] ?? 0);
    const size = Math.abs(height || transform[3] || 0);
    const right = x + (width || 0);
    const last = current?.pieces.at(-1);
    if (str.trim() === '') {
      // A space belongs to the text before it, whatever its height.
      if (current && last && !ended && str !== '') current.pieces.push({ text: ' ', x, right, raised: last.raised });
      ended ||= hasEOL;
      continue;
    }
    let raised = false;
    if (current && last) {
      const up = current.y - y;
      const tall = Math.max(size, current.height);
      // From the last word, not from the blank that sets a table's cells apart.
      const gap = x - (current.pieces.findLast((piece) => piece.text !== ' ') ?? last).right;
      const touches = Math.abs(gap) <= SCRIPT.gap * tall;
      const script = touches && size <= SCRIPT.size * current.height && Math.abs(up) <= SCRIPT.shift * current.height;
      const mark =
        touches && current.height <= SCRIPT.size * size && -up >= SCRIPT.raised * size && -up <= SCRIPT.shift * size && textOf(current.pieces).trim().length <= MARK_LENGTH;
      const back = afterScript && Math.abs(up) <= SCRIPT.raised * tall && gap >= -SCRIPT.gap * tall && gap <= 2 * tall;
      if (script) {
        raised = up >= SCRIPT.raised * current.height;
        afterScript = true;
      } else if (mark) {
        // The line opened with a raised mark: its baseline is that of the text after it.
        for (const piece of current.pieces) piece.raised = true;
        current.y = y;
      } else if (!back && (ended || Math.abs(up) > Math.max(2, size / 2))) {
        lines.push(current);
        current = undefined;
      }
      if (!script) afterScript = false;
    }
    if (!current) current = { pieces: [], y, height: size, printed: true, filled: false };
    // Words drawn apart without a space between them, as in table cells.
    else if (last && x > last.right + 1 && !/\s$/.test(last.text) && !/^\s/.test(str)) current.pieces.push({ text: ' ', x: last.right, right: x, raised: false });
    current.pieces.push({ text: symbolText(str), x, right, raised });
    current.height = Math.max(current.height, size);
    ended = hasEOL;
  }
  if (current) lines.push(current);
  return lines;
}

/** The text of a line's pieces, its raised runs written as exponents. */
function textOf(pieces: Draft['pieces']): string {
  let text = '';
  let raised = '';
  for (const piece of pieces) {
    if (piece.raised) raised += piece.text;
    else {
      text += superscript(text, raised) + piece.text;
      raised = '';
    }
  }
  return text + superscript(text, raised);
}

/** What someone filled in or wrote over the page, and where it is shown. */
interface Filled {
  text: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** What Mezq reads of a pdf.js annotation. */
interface Annotation {
  subtype?: string;
  actions?: Record<string, unknown> | null;
  rect?: number[];
  annotationFlags?: number;
  fieldType?: string | null;
  fieldValue?: unknown;
  password?: boolean;
  checkBox?: boolean;
  radioButton?: boolean;
  exportValue?: unknown;
  buttonValue?: unknown;
  options?: { exportValue: unknown; displayValue: unknown }[];
  /** The lines its appearance shows. */
  textContent?: string[];
  contentsObj?: { str?: string };
}

/** Annotation flags of what is not shown on the screen: hidden, and no view. */
const NOT_SHOWN = 0x02 | 0x20;

/**
 * What a form field or a note shows: a typed value, the options chosen, ☒ or ☐ for a checkbox or a
 * radio button, and the words of a FreeText note. Undefined for what is not document text (other
 * annotations, buttons, signatures) and for a password.
 */
function shownText(annotation: Annotation): string | undefined {
  const drawn = annotation.textContent?.join('\n') ?? '';
  if (annotation.subtype === 'FreeText') return drawn || annotation.contentsObj?.str;
  if (annotation.subtype !== 'Widget' || annotation.password) return undefined;
  const value = annotation.fieldValue;
  if (annotation.checkBox) return value !== null && value === annotation.exportValue && value !== 'Off' ? '☒' : '☐';
  if (annotation.radioButton) return value !== null && value === annotation.buttonValue ? '☒' : '☐';
  if (annotation.fieldType === 'Ch') {
    const chosen: unknown[] = Array.isArray(value) ? value : [value];
    return chosen
      .map((v) => annotation.options?.find((o) => o.exportValue === v)?.displayValue ?? v)
      .filter((v) => typeof v === 'string')
      .join(', ');
  }
  if (annotation.fieldType !== 'Tx') return undefined;
  const typed = typeof value === 'string' ? value : '';
  // The appearance may cut a long value or space it out in boxes; one that differs is what is shown.
  const bare = (text: string) => text.replace(/\s+/g, '');
  return bare(typed).includes(bare(drawn)) ? typed : drawn;
}

/** The filled fields and notes of a page, from top to bottom. */
function filledOf(annotations: readonly Annotation[], viewport: Viewport): Filled[] {
  const filled: Filled[] = [];
  for (const annotation of annotations) {
    if (((annotation.annotationFlags ?? 0) & NOT_SHOWN) !== 0) continue;
    const text = shownText(annotation)?.replace(/\r\n?/g, '\n').trim();
    const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = annotation.rect ?? [];
    if (!text) continue;
    const [ax = 0, ay = 0] = viewport.convertToViewportPoint(x1, y1);
    const [bx = 0, by = 0] = viewport.convertToViewportPoint(x2, y2);
    const place = { left: Math.min(ax, bx), right: Math.max(ax, bx), top: Math.min(ay, by), bottom: Math.max(ay, by) };
    const onPage = place.right > 0 && place.left < viewport.width && place.bottom > 0 && place.top < viewport.height;
    if (onPage && place.right > place.left && place.bottom > place.top) filled.push({ text, ...place });
  }
  return filled.sort((a, b) => a.top + a.bottom - (b.top + b.bottom) || a.left - b.left);
}

/** The height of a line of text in a field that does not say it. */
const FIELD_LINE = 12;

/**
 * Puts a filled value into the page's lines where a reader finds it: on the printed line of its row,
 * at its place from left to right (the label before it, the option after its box); else on a line of
 * its own after the one above it.
 */
function place(lines: Draft[], value: Filled): void {
  const middle = (value.top + value.bottom) / 2;
  const row = lines.filter((line) => {
    // The middle of the small letters: where a box and its option are level.
    const level = line.y - line.height * 0.3;
    return (level >= value.top && level <= value.bottom) || Math.abs(level - middle) <= line.height / 2;
  });
  // A label of several lines beside a tall field ends before the value.
  const line = row.findLast((l) => (l.pieces[0]?.x ?? 0) < value.left) ?? row[0];
  const piece = { text: ` ${value.text} `, x: value.left, right: value.right, raised: false };
  if (line) {
    line.filled = true;
    const at = line.pieces.findIndex((p) => p.right > value.left + 1);
    const over = line.pieces[at];
    if (!over) line.pieces.push(piece);
    else if (over.x >= value.left - 1) line.pieces.splice(at, 0, piece);
    else {
      // Drawn over the blanks of a longer text (`Name: ____ Date: ____`): between the words around it.
      const cut = blankNear(over.text, ((value.left - over.x) / (over.right - over.x)) * over.text.length);
      line.pieces.splice(at, 1, { ...over, text: over.text.slice(0, cut), right: value.left }, piece, { ...over, text: over.text.slice(cut), x: value.left });
    }
    return;
  }
  const height = Math.min(value.bottom - value.top, FIELD_LINE);
  const draft: Draft = { pieces: [piece], y: value.top + 0.75 * height, height, printed: false, filled: true };
  const above = lines.filter((l) => l.y <= draft.y);
  const over = above.filter((l) => (l.pieces[0]?.x ?? 0) < value.right && (l.pieces.at(-1)?.right ?? 0) > value.left);
  const lowest = (some: Draft[]) => some.reduce<Draft | undefined>((low, l) => (low && low.y > l.y ? low : l), undefined);
  const before = lowest(over) ?? lowest(above);
  lines.splice(before ? lines.indexOf(before) + 1 : 0, 0, draft);
}

/** Where to cut `text` nearest to `at` without splitting a word: at a space or a blank to fill in. */
function blankNear(text: string, at: number): number {
  let best = text.length;
  for (let i = 0; i <= text.length; i++) {
    const free = i === 0 || i === text.length || /[\s_]/.test(text[i] as string) || /[\s_]/.test(text[i - 1] as string);
    if (free && Math.abs(i - at) < Math.abs(best - at)) best = i;
  }
  return best;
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
      const match = inMargin(line, page) ? BATES.exec(lineKey(line.text)) : null;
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
    const keys = new Set(page.lines.filter((l) => inMargin(l, page)).map((l) => runningKey(l.text, bates)));
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.6));
  return new Set([...counts].filter(([, n]) => n >= threshold).map(([key]) => key));
}

/** Titles of the bookmarks, by key, with their depth (1 is the top) and whether only one has it. */
async function bookmarks(doc: PDFDocumentProxy): Promise<Map<string, { depth: number; unique: boolean }>> {
  const titles = new Map<string, { depth: number; unique: boolean }>();
  const walk = (items: readonly { title: string; items: readonly unknown[] }[] | null, depth: number) => {
    for (const item of items ?? []) {
      const key = lineKey(item.title);
      const known = titles.get(key);
      if (known) known.unique = false;
      else titles.set(key, { depth, unique: true });
      if (depth < 6) walk(item.items as { title: string; items: unknown[] }[], depth + 1);
    }
  };
  walk(await doc.getOutline(), 1);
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
 * Joins the lines of a paragraph with a space, or without one after a word cut by a hyphen (KNW-D2).
 * The hyphen goes only when the document writes the whole word elsewhere without it and never with
 * it: «investi-gación» becomes «investigación» there, and «risk-based» stays.
 */
function joinLines(lines: readonly string[], words: () => ReadonlySet<string>): string {
  const joined: string[] = [];
  for (const line of lines) {
    const before = joined.at(-1);
    // The end of the line is enough: no word is longer.
    const cut = before === undefined ? undefined : CUT_WORD.exec(before.slice(-100))?.[1]?.toLowerCase().replaceAll('‐', '-');
    const rest = REST.exec(line)?.[0].toLowerCase().replaceAll('‐', '-');
    if (before === undefined) joined.push(line);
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

    const pageLines: PageLines[] = [];
    let characters = 0;
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number);
      const annotations = await inertAnnotations(page);
      const viewport = page.getViewport({ scale: 1 });
      const drafts = linesOf((await page.getTextContent()).items, viewport);
      for (const value of filledOf(annotations, viewport)) place(drafts, value);
      const lines = drafts.map(({ pieces, ...line }) => ({ ...line, text: clean(textOf(pieces)) })).filter((line) => line.text !== '');
      page.cleanup();
      characters += lines.reduce((n, l) => n + l.text.length, 0);
      // The canonical text's cap, checked as pages arrive so a huge document stops early.
      if (characters > MAX_CHARS) throw new ExtractionError('extraction_limits');
      pageLines.push({ lines, height: viewport.height });
    }

    // Bookmarks that name no line of the text (a file's name, titles without their number) tell no heading.
    const bookmarked = pageLines.some((page) => page.lines.some((line) => titles.has(lineKey(line.text))));
    // A line somebody filled in is a form's label and its value, never a heading.
    const headingOf = (line: Line) => (line.filled ? undefined : bookmarked ? titles.get(lineKey(line.text))?.depth : headingLevel(line.text, profile));
    const bates = batesSeries(pageLines);
    const running = runningLines(pageLines, bates);
    // Bookmarked titles already read: printed again in a margin, they are the page's header.
    const read = new Set<string>();
    const isHeader = (line: Line, page: PageLines) => {
      if (!inMargin(line, page)) return false;
      const key = lineKey(line.text);
      if (headingOf(line) === undefined) return running.has(runningKey(line.text, bates));
      return bookmarked && titles.get(key)?.unique === true && (read.has(key) || page.lines.some((l) => !inMargin(l, page) && lineKey(l.text) === key));
    };
    let vocabulary: Set<string> | undefined;
    const words = () => (vocabulary ??= new Set(pageLines.flatMap((page) => page.lines.flatMap((line) => line.text.toLowerCase().replaceAll('‐', '-').match(WORDS) ?? []))));
    // Counted on what is left: a page with only its header and footer (a scan between them) has no
    // text, nor has one with only filled fields over a scan.
    const withoutText: number[] = [];
    const builder = new TextBuilder();
    const pages: Page[] = [];
    pageLines.forEach((page, index) => {
      const number = index + 1;
      const lines = page.lines.filter((line) => !isHeader(line, page));
      if (!lines.some((line) => line.printed)) withoutText.push(number);
      const start = builder.text === '' ? 0 : builder.text.length + 2;
      let paragraph: string[] = [];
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
          if (bookmarked) read.add(lineKey(line.text));
          previous = undefined;
          continue;
        }
        // A gap of more than one and a half lines starts another paragraph.
        if (previous && line.y - previous.y > 1.5 * Math.max(previous.height, line.height, 1)) flush();
        paragraph.push(line.text);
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
