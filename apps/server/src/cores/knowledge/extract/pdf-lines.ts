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
  y: number;
  size: number;
  raised: boolean;
}

/** A line while it is put together, piece by piece. */
interface Draft {
  pieces: Piece[];
  y: number;
  height: number;
}

/**
 * What tells an exponent (or an index) from the text it follows, in parts of that text's height. In
 * the PDFs measured (Word, LibreOffice, the Commission's and the ICH's) they are 0.58 to 0.67 of the
 * size, raised 0.33 to 0.46 and within 0.02 of the text before them. A raised digit that touches the
 * text and does not look like that may be an exponent or not: «10» and a 6 read neither 106 nor 10⁶,
 * nor a raised 1 and «25 mg» 125 mg.
 */
const SCRIPT = { smallest: 0.45, largest: 0.8, shift: 0.6, raised: 0.25, level: 0.1, near: 0.3 };
/** An exponent or a reference mark (`1`, `(a)`, `2, 3`) is this long at most. */
const MARK_LENGTH = 8;
const FIGURE = /[\d+\-−–]/g;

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
  // The last text on the baseline: a scanned line may slant, so a raise is measured from it, not from the line's start.
  let base = { y: 0, size: 0 };
  for (const item of items) {
    if (typeof item !== 'object' || item === null || !('str' in item)) continue;
    const { str, transform, width, height, hasEOL } = item as { str: string; transform: number[]; width: number; height: number; hasEOL: boolean };
    const [x = 0, y = 0] = viewport.convertToViewportPoint(transform[4] ?? 0, transform[5] ?? 0);
    const size = Math.abs(height || transform[3] || 0);
    // Where it ends: pdf.js gives a slanted line as one text with the place of its start.
    const [cos = 0, sin = 0] = transform.map((v) => v / (Math.hypot(transform[0] ?? 0, transform[1] ?? 0) || 1));
    const [endX = 0, endY = 0] = viewport.convertToViewportPoint((transform[4] ?? 0) + (width || 0) * cos, (transform[5] ?? 0) + (width || 0) * sin);
    const slanted = Math.abs(endY - y) < 0.2 * Math.abs(endX - x);
    const [right, end] = slanted ? [endX, endY] : [x + (width || 0), y];
    const last = current?.pieces.at(-1);
    if (str.trim() === '') {
      // A space belongs to the text before it, whatever its height.
      if (current && last && !ended && str !== '') current.pieces.push({ ...last, text: ' ', x, right });
      ended ||= hasEOL;
      continue;
    }
    let raised = false;
    let text = symbolText(str);
    if (current && last) {
      const up = base.y - y;
      const tall = Math.max(size, base.size);
      // From the last word, not from the blank that sets a table's cells apart.
      const gap = x - (current.pieces.findLast((piece) => piece.text !== ' ') ?? last).right;
      const near = Math.abs(gap) <= SCRIPT.near * tall;
      const isScript = (small: number, large: number) => near && small >= SCRIPT.smallest * large && small <= SCRIPT.largest * large && Math.abs(up) <= SCRIPT.shift * large;
      const script = isScript(size, base.size) && str.trim().length <= MARK_LENGTH;
      const mark = isScript(current.height, size) && -up >= SCRIPT.raised * size && textOf(current.pieces).trim().length <= MARK_LENGTH;
      const back = afterScript && Math.abs(up) <= SCRIPT.level * tall && gap >= -SCRIPT.near * tall && gap <= 2 * tall;
      const stays = script || mark || back || (!ended && Math.abs(current.y - y) <= Math.max(2, size / 2));
      const joined = stays && !isApart(last, x, tall);
      if (script && up >= SCRIPT.raised * base.size) raised = true;
      else if (joined && up > SCRIPT.level * tall) text = text.replace(FIGURE, UNREADABLE);
      if (mark) {
        // The line opened with a raised mark: its baseline is that of the text after it.
        for (const piece of current.pieces) piece.raised = true;
        current.y = y;
      } else if (!stays) {
        lines.push(current);
        current = undefined;
      } else if (joined && !last.raised && size >= last.size && y - last.y > SCRIPT.level * tall && /^[.,]?\d/.test(str)) {
        // The figure before this one is raised, but not as a mark is.
        last.text = last.text.replace(FIGURE, UNREADABLE);
        if (current.pieces.length === 1) current.y = y;
      }
      afterScript = script;
    }
    if (!afterScript) base = { y: end, size };
    if (!current) current = { pieces: [], y, height: size };
    else if (last && !/\s$/.test(last.text) && !/^\s/.test(str) && isApart(last, x, size)) current.pieces.push({ ...last, text: ' ', x: last.right, right: x, raised: false });
    current.pieces.push({ text, x, right, y, size, raised });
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
