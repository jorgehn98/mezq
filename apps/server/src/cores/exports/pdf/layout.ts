import type { FontUse } from './text.ts';
import { num, textString } from './writer.ts';

// The layout (EXP-D1): stacked blocks (text, a quote with a left rule, a label and value row of two
// fixed columns, a rule) broken into lines by the fonts' advances, then into pages. Words break at
// spaces; a token wider than its column (a hash, a URL) breaks between characters. Line feeds are
// kept as line breaks; spaces and tabs between words are written as one space. A paragraph never
// leaves its first line alone at the foot of a page nor its last line alone at the head of the next;
// a block marked `keep` stays with what follows it, and one marked `whole` keeps all its lines
// together, so a run of `keep` and `whole` blocks (a quote with its anchor, attribution and note)
// is never split across pages unless it does not fit on an empty one. Pages are laid out first; the
// running header and footer, which need the page count, are drawn on them afterwards, but go first
// and last in each page's content, as pagination artifacts, so the reading order is header, body,
// footer.

export type Rgb = readonly [number, number, number];
export type Style = { font: FontUse; size: number; color: Rgb };
export type Run = { text: string; style: Style };

export type Block =
  | { kind: 'text'; runs: Run[]; before?: number; keep?: boolean; whole?: boolean; indent?: number; quote?: boolean }
  | { kind: 'row'; label: Run[]; value: Run[]; before?: number; keep?: boolean; whole?: boolean }
  | { kind: 'rule'; before?: number; keep?: boolean };

export type Frame = {
  width: number;
  height: number;
  /** The body's box, measured from the top of the page: from `top` (`firstTop` on the first page) to `bottom`, and from `left` to `right`. */
  firstTop: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** The label column of a row and the gap after it. */
  labelWidth: number;
  gap: number;
  ruleColor: Rgb;
};

/** Where on the page something is drawn: the running header and footer are artifacts, outside the body's reading order. */
export type Part = 'header' | 'body' | 'footer';

const LEADING = 1.4;
const QUOTE_INDENT = 10;

type Word = { text: string; style: Style; width: number; space: number; newline: boolean };
export type Line = { words: Word[]; height: number };
type Item = { height: number; before: number; keep: boolean; draw: (page: Page, top: number) => void };

/** One page's content stream, in PDF operators. Coordinates are taken from the top of the page. */
export class Page {
  readonly #parts: Record<Part, string[]> = { header: [], body: [], footer: [] };
  readonly height: number;

  constructor(height: number) {
    this.height = height;
  }

  /** `text` in one style with its baseline at `baseline`, inside an ActualText span when it needs one (text.ts). */
  text(x: number, baseline: number, text: string, style: Style, part: Part = 'body'): void {
    const [r, g, b] = style.color;
    const { stretches, actualText } = style.font.encode(text);
    const [first, ...rest] = stretches;
    const strings = [`<${first?.hex ?? ''}> Tj`, ...rest.map((s) => `/${s.resource} ${num(style.size)} Tf <${s.hex}> Tj`)].join(' ');
    const shown = actualText === null ? strings : `/Span << /ActualText ${textString(actualText)} >> BDC ${strings} EMC`;
    this.#parts[part].push(`BT /${first?.resource ?? style.font.resource} ${num(style.size)} Tf ${num(r)} ${num(g)} ${num(b)} rg 1 0 0 1 ${num(x)} ${num(this.height - baseline)} Tm ${shown} ET`);
  }

  line(x1: number, y1: number, x2: number, y2: number, width: number, color: Rgb, part: Part = 'body'): void {
    const [r, g, b] = color;
    this.#parts[part].push(`${num(r)} ${num(g)} ${num(b)} RG ${num(width)} w ${num(x1)} ${num(this.height - y1)} m ${num(x2)} ${num(this.height - y2)} l S`);
  }

  /** Operators already in PDF coordinates (a vector drawing), kept apart from the text state with q … Q. */
  graphics(ops: string, part: Part = 'body'): void {
    this.#parts[part].push(`q\n${ops}\nQ`);
  }

  get content(): string {
    const artifact = (subtype: string, ops: string[]) => (ops.length ? [`/Artifact << /Type /Pagination /Subtype /${subtype} >> BDC`, ...ops, 'EMC'] : []);
    return [...artifact('Header', this.#parts.header), ...this.#parts.body, ...artifact('Footer', this.#parts.footer)].join('\n');
  }
}

/** The runs as words: each with its style, its width and the width of the space before it (0 when glued to the previous one). */
function wordsOf(runs: Run[]): Word[] {
  const out: Word[] = [];
  let space = false;
  let newline = false;
  for (const run of runs) {
    for (const piece of run.text.normalize('NFC').split(/(\n|[ \t]+)/)) {
      if (piece === '') continue;
      if (piece === '\n') {
        if (newline) out.push({ text: '', style: run.style, width: 0, space: 0, newline: true });
        newline = true;
        space = false;
      } else if (/^[ \t]+$/.test(piece)) {
        space = true;
      } else {
        out.push({ text: piece, style: run.style, width: run.style.font.width(piece, run.style.size), space: space ? run.style.font.width(' ', run.style.size) : 0, newline });
        space = false;
        newline = false;
      }
    }
  }
  return out;
}

/** A word wider than `max` cut between characters into pieces that fit; each character is measured once. */
function pieces(word: Word, max: number): Word[] {
  const out: Word[] = [];
  let text = '';
  let width = 0;
  const cut = () => out.push({ ...word, text, width, space: out.length ? 0 : word.space, newline: out.length ? true : word.newline });
  for (const char of word.text) {
    const advance = word.style.font.width(char, word.style.size);
    if (text && width + advance > max) {
      cut();
      text = '';
      width = 0;
    }
    text += char;
    width += advance;
  }
  cut();
  return out;
}

/** The runs broken into lines no wider than `max`. An empty text is one empty line. */
export function breakLines(runs: Run[], max: number): Line[] {
  const words = wordsOf(runs).flatMap((w) => (w.width > max ? pieces(w, max) : [w]));
  const sizeOf = (line: Word[]) => Math.max(0, ...line.map((w) => w.style.size), ...runs.map((r) => r.style.size));
  const lines: Line[] = [];
  let current: Word[] = [];
  let x = 0;
  const flush = () => {
    lines.push({ words: current, height: sizeOf(current) * LEADING });
    current = [];
    x = 0;
  };
  for (const word of words) {
    if (word.newline && (current.length || lines.length)) flush();
    const space = current.length ? word.space : 0;
    if (current.length && x + space + word.width > max) flush();
    const placed = { ...word, space: current.length ? word.space : 0 };
    current.push(placed);
    x += placed.space + placed.width;
  }
  if (current.length || !lines.length) flush();
  return lines;
}

/** A line drawn from `x` with its top at `top`: consecutive words of one style go in one string, with their spaces. */
export function drawLine(page: Page, line: Line, x: number, top: number, part: Part = 'body'): void {
  const baseline = top + line.height * 0.72;
  let at = x;
  let start = 0;
  while (start < line.words.length) {
    const style = (line.words[start] as Word).style;
    let end = start;
    let text = '';
    let width = 0;
    while (end < line.words.length && (line.words[end] as Word).style === style) {
      const w = line.words[end] as Word;
      text += (w.space > 0 ? ' ' : '') + w.text;
      width += w.space + w.width;
      end++;
    }
    if (text) page.text(at, baseline, text, style, part);
    at += width;
    start = end;
  }
}

/** A block's lines as items: the first two and the last two lines of a paragraph keep together, all of them in a `whole` block. */
function itemsOf(block: Block, frame: Frame): Item[] {
  const before = block.before ?? 0;
  const width = frame.right - frame.left;
  if (block.kind === 'rule') {
    return [{ height: 6, before, keep: block.keep ?? false, draw: (page, top) => page.line(frame.left, top + 3, frame.right, top + 3, 0.5, frame.ruleColor) }];
  }
  let rows: { height: number; draw: (page: Page, top: number) => void }[];
  if (block.kind === 'text') {
    const indent = (block.indent ?? 0) + (block.quote ? QUOTE_INDENT : 0);
    const x = frame.left + indent;
    rows = breakLines(block.runs, width - indent).map((line) => ({
      height: line.height,
      draw: (page, top) => {
        if (block.quote) page.line(frame.left + (block.indent ?? 0) + 1, top, frame.left + (block.indent ?? 0) + 1, top + line.height, 1.5, frame.ruleColor);
        drawLine(page, line, x, top);
      },
    }));
  } else {
    // The label is drawn whole with the row's first line, so it is read before the value; the lines
    // it spans keep together.
    const labels = breakLines(block.label, frame.labelWidth);
    const values = breakLines(block.value, width - frame.labelWidth - frame.gap);
    const heights = Array.from({ length: Math.max(labels.length, values.length) }, (_, i) => Math.max(labels[i]?.height ?? 0, values[i]?.height ?? 0));
    rows = heights.map((height, i) => ({
      height,
      draw: (page: Page, top: number) => {
        if (i === 0) {
          let at = top;
          labels.forEach((label, j) => {
            const h = heights[j] as number;
            drawLine(page, label, frame.left, at + (h - label.height));
            at += h;
          });
        }
        const value = values[i];
        if (value) drawLine(page, value, frame.left + frame.labelWidth + frame.gap, top + (height - value.height));
      },
    }));
    const last = rows.length - 1;
    return rows.map((row, i) => ({ ...row, before: i === 0 ? before : 0, keep: i === last ? (block.keep ?? false) : (block.whole ?? false) || i === 0 || i === last - 1 || i < labels.length - 1 }));
  }
  const last = rows.length - 1;
  return rows.map((row, i) => ({ ...row, before: i === 0 ? before : 0, keep: i === last ? (block.keep ?? false) : (block.whole ?? false) || i === 0 || i === last - 1 }));
}

/**
 * The blocks laid out on pages, then `decorate` called on each page with its number and the
 * count: the second pass, for the running header and footer.
 */
export function layOut(blocks: Block[], frame: Frame, decorate: (page: Page, number: number, count: number) => void): Page[] {
  const items = blocks.flatMap((b) => itemsOf(b, frame));
  const pages = [new Page(frame.height)];
  let top = frame.firstTop;
  let y = top;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Item;
    const atTop = y === top;
    // What must go with this item: it and every item it keeps with, transitively.
    let chain = (atTop ? 0 : item.before) + item.height;
    for (let j = i; (items[j] as Item).keep && j + 1 < items.length; ) {
      j++;
      chain += (items[j] as Item).before + (items[j] as Item).height;
    }
    // On a new page the item's space before is dropped: the group fits there if it fits without it.
    const fitsAnEmptyPage = chain - (atTop ? 0 : item.before) <= frame.bottom - frame.top;
    if (!atTop && (fitsAnEmptyPage ? y + chain > frame.bottom : y + item.before + item.height > frame.bottom)) {
      pages.push(new Page(frame.height));
      top = frame.top;
      y = top;
    }
    const before = y === top ? 0 : item.before;
    item.draw(pages.at(-1) as Page, y + before);
    y += before + item.height;
  }
  pages.forEach((page, i) => decorate(page, i + 1, pages.length));
  return pages;
}
