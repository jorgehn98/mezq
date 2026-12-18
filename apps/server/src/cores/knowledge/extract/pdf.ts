import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { clean, ExtractionError, headingLevel, lineKey, MAX_CHARS, MAX_PAGES, TextBuilder, type AnchorProfile, type Extraction, type Page } from './text.ts';

/**
 * The PDF reader (KNW-D2), with pdf.js and nothing from the network: fonts and character maps come
 * from the package's own files, and font faces, XFA and image decoders are off. pdf.js 6 builds no
 * code from a file's fonts or functions (its `isEvalSupported` option is gone with that code), and the
 * child process refuses code generation from strings anyway. It runs only in runInProcess(), under a
 * memory ceiling, because pdf.js inflates streams outside the JavaScript heap.
 *
 * Text comes page by page in reading order as pdf.js lays it out, placed on the page as it is shown
 * (its /Rotate applied). Lines repeated in the top or bottom tenth of most pages (running headers and footers, page numbers) are left out of the
 * canonical text, unless they are headings. Headings are the document's bookmarks when it has them,
 * else lines numbered as the anchor profile says. Each page records its printed label (PageLabels) and its span of the text. A page
 * left with no line once its running header and footer are gone counts as a page without text.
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
}

/** The page as shown (its /Rotate applied): where a point of the page's own space lands. */
interface Viewport {
  height: number;
  convertToViewportPoint(x: number, y: number): number[];
}

/**
 * pdf.js text items to lines, in the coordinates of the page as shown: a new line at an end-of-line
 * mark or where the baseline moves. A page rotated by /Rotate reads like any other.
 */
function linesOf(items: readonly unknown[], viewport: Viewport): Line[] {
  const lines: Line[] = [];
  let current: (Line & { right: number }) | undefined;
  for (const item of items) {
    if (typeof item !== 'object' || item === null || !('str' in item)) continue;
    const { str, transform, width, height, hasEOL } = item as { str: string; transform: number[]; width: number; height: number; hasEOL: boolean };
    const [x = 0, y = 0] = viewport.convertToViewportPoint(transform[4] ?? 0, transform[5] ?? 0);
    const size = Math.abs(height || transform[3] || 0);
    if (current && Math.abs(y - current.y) > Math.max(2, size / 2)) {
      lines.push(current);
      current = undefined;
    }
    if (str !== '') {
      if (!current) current = { text: '', y, height: size, right: x };
      // Words drawn apart without a space between them, as in table cells.
      else if (x > current.right + 1 && !/\s$/.test(current.text) && !/^\s/.test(str)) current.text += ' ';
      current.text += str;
      current.right = x + (width || 0);
      current.height = Math.max(current.height, size);
    }
    if (hasEOL && current) {
      lines.push(current);
      current = undefined;
    }
  }
  if (current) lines.push(current);
  return lines.filter((line) => line.text.trim() !== '');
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

/** Titles of the bookmarks, by key, with their depth (1 is the top). */
async function bookmarks(doc: PDFDocumentProxy): Promise<Map<string, number>> {
  const titles = new Map<string, number>();
  const walk = (items: readonly { title: string; items: readonly unknown[] }[] | null, depth: number) => {
    for (const item of items ?? []) {
      if (!titles.has(lineKey(item.title))) titles.set(lineKey(item.title), depth);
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

async function refuseActivePage(page: { getAnnotations(): Promise<unknown[]>; getJSActions(): Promise<unknown> }): Promise<void> {
  if (await page.getJSActions()) throw new ExtractionError('pdf_javascript');
  for (const annotation of await page.getAnnotations()) {
    const { subtype, actions } = annotation as { subtype?: string; actions?: Record<string, unknown> | null };
    if (subtype === 'FileAttachment') throw new ExtractionError('pdf_embedded_file');
    if (actions && Object.keys(actions).length > 0) throw new ExtractionError('pdf_javascript');
  }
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
      await refuseActivePage(page);
      const viewport = page.getViewport({ scale: 1 });
      const lines = linesOf((await page.getTextContent()).items, viewport);
      page.cleanup();
      characters += lines.reduce((n, l) => n + l.text.length, 0);
      // The canonical text's cap, checked as pages arrive so a huge document stops early.
      if (characters > MAX_CHARS) throw new ExtractionError('extraction_limits');
      pageLines.push({ lines, height: viewport.height });
    }

    // A heading is never a running header, even when it repeats in the margins.
    const headingOf = (line: Line) => (titles.size > 0 ? titles.get(lineKey(line.text)) : headingLevel(clean(line.text), profile));
    const bates = batesSeries(pageLines);
    const running = runningLines(pageLines, bates);
    // Counted on what is left: a page with only its header and footer (a scan between them) has no text.
    const withoutText: number[] = [];
    const builder = new TextBuilder();
    const pages: Page[] = [];
    pageLines.forEach((page, index) => {
      const number = index + 1;
      const lines = page.lines.filter((line) => !(inMargin(line, page) && running.has(runningKey(line.text, bates)) && headingOf(line) === undefined));
      if (lines.length === 0) withoutText.push(number);
      const start = builder.text === '' ? 0 : builder.text.length + 2;
      let paragraph: string[] = [];
      let previous: Line | undefined;
      const flush = () => {
        if (paragraph.length > 0) builder.add(paragraph.join(' '), { kind: 'paragraph', page: number });
        paragraph = [];
      };
      for (const line of lines) {
        const level = headingOf(line);
        if (level !== undefined) {
          flush();
          builder.add(line.text, { kind: 'heading', level, page: number, ...(titles.size > 0 ? {} : { inferred: true }) });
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
      pages.push({ number, label: labels?.[index] ?? null, start: Math.min(start, end), end });
    });

    const text = builder.text;
    const status = text === '' ? 'requires_ocr' : withoutText.length > 0 ? 'with_gaps' : 'complete';
    return { format: 'pdf', status, text, blocks: builder.blocks, pages, pagesWithoutText: withoutText };
  } finally {
    await loading.destroy();
  }
}
