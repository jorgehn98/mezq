import type { FontUse } from './text.ts';
import { num, textString } from './writer.ts';

// The layout (EXP-D1): stacked blocks (text, a quote with a left rule, a label and value row of two
// fixed columns, a rule) broken into lines by the fonts' advances, then into pages. Words break at
// spaces; a token wider than its column (a hash, a URL) breaks between characters. Line feeds are
// kept as line breaks; spaces and tabs between words are written as one space. A paragraph never
// leaves its first line alone at the foot of a page nor its last line alone at the head of the next,
// and a block marked `keep` stays with the first lines of the next one. Pages are drawn first; the
// running header and footer, which need the page count, are drawn on them afterwards.

export type Rgb = readonly [number, number, number];
export type Style = { font: FontUse; size: number; color: Rgb };
export type Run = { text: string; style: Style };

export type Block =
  | { kind: 'text'; runs: Run[]; before?: number; keep?: boolean; indent?: number; quote?: boolean }
  | { kind: 'row'; label: Run[]; value: Run[]; before?: number; keep?: boolean }
  | { kind: 'rule'; before?: number; keep?: boolean };

export type Frame = {
  width: number;
  height: number;
  /** The body's box: from `top` to `bottom`, measured from the top of the page, and from `left` to `right`. */
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** The label column of a row and the gap after it. */
  labelWidth: number;
  gap: number;
  ruleColor: Rgb;
};

const LEADING = 1.4;
const QUOTE_INDENT = 10;

type Word = { text: string; style: Style; width: number; space: number; newline: boolean };
type Line = { words: Word[]; height: number };
type Item = { height: number; before: number; keep: boolean; draw: (page: Page, top: number) => void };

/** One page's content stream, in PDF operators. Coordinates are taken from the top of the page. */
export class Page {
  readonly #ops: string[] = [];
  readonly #height: number;

  constructor(height: number) {
    this.#height = height;
  }

  /** `text` in one style with its baseline at `baseline`. */
  text(x: number, baseline: number, text: string, style: Style): void {
    const [r, g, b] = style.color;
    const shown = style.font
      .encode(text)
      .map((s) => (s.actualText === null ? `<${s.hex}> Tj` : `/Span << /ActualText ${textString(s.actualText)} >> BDC <${s.hex}> Tj EMC`))
      .join(' ');
    this.#ops.push(`BT /${style.font.resource} ${num(style.size)} Tf ${num(r)} ${num(g)} ${num(b)} rg 1 0 0 1 ${num(x)} ${num(this.#height - baseline)} Tm ${shown} ET`);
  }

  line(x1: number, y1: number, x2: number, y2: number, width: number, color: Rgb): void {
    const [r, g, b] = color;
    this.#ops.push(`${num(r)} ${num(g)} ${num(b)} RG ${num(width)} w ${num(x1)} ${num(this.#height - y1)} m ${num(x2)} ${num(this.#height - y2)} l S`);
  }

  get content(): string {
    return this.#ops.join('\n');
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

/** A word wider than `max` cut between characters into pieces that fit. */
function pieces(word: Word, max: number): Word[] {
  const out: Word[] = [];
  let text = '';
  for (const char of word.text) {
    if (text && word.style.font.width(text + char, word.style.size) > max) {
      out.push({ ...word, text, width: word.style.font.width(text, word.style.size), space: out.length ? 0 : word.space, newline: out.length ? true : word.newline });
      text = '';
    }
    text += char;
  }
  out.push({ ...word, text, width: word.style.font.width(text, word.style.size), space: out.length ? 0 : word.space, newline: out.length ? true : word.newline });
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

/** A line drawn from `x`: consecutive words of one style go in one string, with their spaces. */
function drawLine(page: Page, line: Line, x: number, top: number) {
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
    if (text) page.text(at, baseline, text, style);
    at += width;
    start = end;
  }
}

/** A block's lines as items: the first two and the last two lines of a paragraph keep together. */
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
    const labels = breakLines(block.label, frame.labelWidth);
    const values = breakLines(block.value, width - frame.labelWidth - frame.gap);
    rows = Array.from({ length: Math.max(labels.length, values.length) }, (_, i) => {
      const [label, value] = [labels[i], values[i]];
      const height = Math.max(label?.height ?? 0, value?.height ?? 0);
      return {
        height,
        draw: (page: Page, top: number) => {
          if (label) drawLine(page, label, frame.left, top + (height - label.height));
          if (value) drawLine(page, value, frame.left + frame.labelWidth + frame.gap, top + (height - value.height));
        },
      };
    });
  }
  const last = rows.length - 1;
  return rows.map((row, i) => ({ ...row, before: i === 0 ? before : 0, keep: i === last ? (block.keep ?? false) : i === 0 || i === last - 1 }));
}

/**
 * The blocks laid out on pages, then `decorate` called on each page with its number and the
 * count: the second pass, for the running header and footer.
 */
export function layOut(blocks: Block[], frame: Frame, decorate: (page: Page, number: number, count: number) => void): Page[] {
  const items = blocks.flatMap((b) => itemsOf(b, frame));
  const body = frame.bottom - frame.top;
  const pages = [new Page(frame.height)];
  let y = frame.top;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Item;
    const atTop = y === frame.top;
    let chain = (atTop ? 0 : item.before) + item.height;
    for (let j = i; (items[j] as Item).keep && j + 1 < items.length; ) {
      j++;
      chain += (items[j] as Item).before + (items[j] as Item).height;
    }
    if (!atTop && (y + chain > frame.bottom && chain <= body ? true : y + item.before + item.height > frame.bottom)) {
      pages.push(new Page(frame.height));
      y = frame.top;
    }
    const before = y === frame.top ? 0 : item.before;
    item.draw(pages.at(-1) as Page, y + before);
    y += before + item.height;
  }
  pages.forEach((page, i) => decorate(page, i + 1, pages.length));
  return pages;
}
