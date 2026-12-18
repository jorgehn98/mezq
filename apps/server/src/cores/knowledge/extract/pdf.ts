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
 * Text comes page by page in reading order as pdf.js lays it out. Lines repeated at the top or the
 * bottom of most pages (running headers and footers, page numbers) are left out of the canonical
 * text. Headings are the document's bookmarks when it has them, else lines numbered as the anchor
 * profile says. Each page records its printed label (PageLabels) and its span of the text.
 */

const pdfjsRoot = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const LOCAL_FILES = {
  cMapUrl: `${join(pdfjsRoot, 'cmaps')}/`,
  cMapPacked: true,
  standardFontDataUrl: `${join(pdfjsRoot, 'standard_fonts')}/`,
  wasmUrl: `${join(pdfjsRoot, 'wasm')}/`,
};

interface Line {
  text: string;
  y: number;
  height: number;
}

/** pdf.js text items to lines: a new line at an end-of-line mark or where the baseline moves. */
function linesOf(items: readonly unknown[]): Line[] {
  const lines: Line[] = [];
  let current: (Line & { right: number }) | undefined;
  for (const item of items) {
    if (typeof item !== 'object' || item === null || !('str' in item)) continue;
    const { str, transform, width, height, hasEOL } = item as { str: string; transform: number[]; width: number; height: number; hasEOL: boolean };
    const x = transform[4] ?? 0;
    const y = transform[5] ?? 0;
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

/** Lines that repeat at the top or the bottom of most pages, by their words with digits ignored. */
function runningLines(pages: readonly Line[][]): Set<string> {
  const counts = new Map<string, number>();
  for (const lines of pages) {
    const edges = new Set([...lines.slice(0, 2), ...lines.slice(-2)].map((l) => lineKey(l.text).replace(/\d+/g, '#')));
    for (const key of edges) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  // With three pages or more, a line on most of them (at least three) is a running header or footer.
  const threshold = Math.max(3, Math.ceil(pages.length * 0.6));
  return new Set(pages.length < 3 ? [] : [...counts].filter(([, n]) => n >= threshold).map(([key]) => key));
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

    const pageLines: Line[][] = [];
    const withoutText: number[] = [];
    let characters = 0;
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number);
      await refuseActivePage(page);
      const lines = linesOf((await page.getTextContent()).items);
      page.cleanup();
      characters += lines.reduce((n, l) => n + l.text.length, 0);
      // The canonical text's cap, checked as pages arrive so a huge document stops early.
      if (characters > MAX_CHARS) throw new ExtractionError('extraction_limits');
      if (lines.length === 0) withoutText.push(number);
      pageLines.push(lines);
    }

    const running = runningLines(pageLines);
    const builder = new TextBuilder();
    const pages: Page[] = [];
    pageLines.forEach((all, index) => {
      const number = index + 1;
      const lines = all.filter((line, i) => !((i < 2 || i >= all.length - 2) && running.has(lineKey(line.text).replace(/\d+/g, '#'))));
      const start = builder.text === '' ? 0 : builder.text.length + 2;
      let paragraph: string[] = [];
      let previous: Line | undefined;
      const flush = () => {
        if (paragraph.length > 0) builder.add(paragraph.join(' '), { kind: 'paragraph', page: number });
        paragraph = [];
      };
      for (const line of lines) {
        const key = lineKey(line.text);
        const level = titles.size > 0 ? titles.get(key) : headingLevel(clean(line.text), profile);
        if (level !== undefined) {
          flush();
          builder.add(line.text, { kind: 'heading', level, page: number });
          previous = undefined;
          continue;
        }
        // A gap of more than one and a half lines starts another paragraph.
        if (previous && previous.y - line.y > 1.5 * Math.max(previous.height, line.height, 1)) flush();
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
