import { symbolText, UNREADABLE } from './symbols.ts';
import { clean, ExponentText } from './text.ts';

/** The lines of a PDF page, put together from the pieces of text pdf.js gives (KNW-D2). */

/** The page as shown (its /Rotate applied): where a point of the page's own space lands. */
export interface Viewport {
  width: number;
  height: number;
  convertToViewportPoint(x: number, y: number): number[];
}

/** A line as the page is shown: `y` is its baseline from the top of the rotated page, growing downwards. */
export interface Line {
  text: string;
  left: number;
  right: number;
  y: number;
  height: number;
  /** A form field or a note: a paragraph of its own (pdf-fields.ts), not printed on the page. */
  filled: boolean;
}

interface Piece {
  text: string;
  x: number;
  right: number;
  raised: boolean;
}

/** A line while it is put together, piece by piece. */
interface Draft {
  pieces: Piece[];
  y: number;
  height: number;
}

/**
 * What tells an exponent (or an index) from the text of its line, in parts of the line's height. In
 * the PDFs measured (Word, LibreOffice, the Commission's and the ICH's) they are 0.58 to 0.67 of the
 * size, raised 0.33 to 0.46 and within 0.02 of the text before them. A raised digit that touches the
 * text and does not look like that may be an exponent or not: «10» and a 6 read neither 106 nor 10⁶.
 */
const SCRIPT = { smallest: 0.45, largest: 0.8, shift: 0.6, raised: 0.25, level: 0.1, near: 0.3 };
/** An exponent or a reference mark (`1`, `(a)`, `2, 3`) is this long at most. */
const MARK_LENGTH = 8;

/**
 * pdf.js text items to lines, in the coordinates of the page as shown: a new line at an end-of-line
 * mark or where the baseline moves, except for exponents and indexes, which stay on their line. A page
 * rotated by /Rotate reads like any other.
 */
export function linesOf(items: readonly unknown[], viewport: Viewport): Line[] {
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
    let text = symbolText(str);
    if (current && last) {
      const up = current.y - y;
      const tall = Math.max(size, current.height);
      // From the last word, not from the blank that sets a table's cells apart.
      const gap = x - (current.pieces.findLast((piece) => piece.text !== ' ') ?? last).right;
      const near = Math.abs(gap) <= SCRIPT.near * tall;
      const isScript = (small: number, large: number) => near && small >= SCRIPT.smallest * large && small <= SCRIPT.largest * large && Math.abs(up) <= SCRIPT.shift * large;
      const script = isScript(size, current.height) && str.trim().length <= MARK_LENGTH;
      const mark = isScript(current.height, size) && -up >= SCRIPT.raised * size && textOf(current.pieces).trim().length <= MARK_LENGTH;
      const back = afterScript && Math.abs(up) <= SCRIPT.level * tall && gap >= -SCRIPT.near * tall && gap <= 2 * tall;
      const stays = script || mark || back || (!ended && Math.abs(up) <= Math.max(2, size / 2));
      if (script && up >= SCRIPT.raised * current.height) raised = true;
      else if (stays && up > SCRIPT.level * tall && !isApart(last, x, tall)) text = text.replace(/[\d+\-−–]/g, UNREADABLE);
      if (mark) {
        // The line opened with a raised mark: its baseline is that of the text after it.
        for (const piece of current.pieces) piece.raised = true;
        current.y = y;
      } else if (!stays) {
        lines.push(current);
        current = undefined;
      }
      afterScript = script;
    }
    if (!current) current = { pieces: [], y, height: size };
    else if (last && !/\s$/.test(last.text) && !/^\s/.test(str) && isApart(last, x, size)) current.pieces.push({ text: ' ', x: last.right, right: x, raised: false });
    current.pieces.push({ text, x, right, raised });
    current.height = Math.max(current.height, size);
    ended = hasEOL;
  }
  if (current) lines.push(current);
  return lines
    .map(({ pieces, y, height }) => ({ text: clean(textOf(pieces)), left: Math.min(...pieces.map((p) => p.x)), right: Math.max(...pieces.map((p) => p.right)), y, height, filled: false }))
    .filter((line) => line.text !== '');
}

/** Whether text at `x` is drawn apart from the piece before it, as in table cells: after a blank, a gap, or back at its left. */
const isApart = (last: Piece, x: number, size: number) => /\s$/.test(last.text) || x > last.right + 1 || x < last.right - size;

/** The text of a line's pieces, its raised runs written as exponents. */
function textOf(pieces: readonly Piece[]): string {
  const text = new ExponentText();
  for (const piece of pieces) text.add(piece.text, piece.raised);
  return text.toString();
}
