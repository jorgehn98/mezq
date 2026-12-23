/**
 * How two texts are compared (EVL-D5, EVL-D7): one folding, with where in the original text each of
 * its units comes from. It keeps what a reader reads and drops how it was written: compatibility
 * forms (ligatures, fullwidth and mathematical letters, `№`, `ª`), case, combining marks but the tilde
 * of `ñ`, invisible characters, the kind of quote and dash, and the length and kind of white space.
 *
 * `term`, for looking for protected names, where a match too many costs little: every quote is one, `_`
 * is white space, and white space around a hyphen is dropped.
 *
 * `quote`, for checking a citation, where a match too many is a false one: nothing that makes another
 * figure or another meaning is dropped. Superscripts, subscripts, fractions and the like stay as they
 * are (10⁶ is not 106, nor m² m2), and so do marks on anything but a letter (≠ is not =), and 5′ is not 5″.
 */
export type Folding = 'term' | 'quote';

export interface Folded {
  units: Uint16Array;
  /** Where each unit comes from: whole characters with their marks, `to` excluded. */
  from: Int32Array;
  to: Int32Array;
  /** Whether the unit's character starts, and ends, a word that goes on beside it (OPENS, CLOSES). */
  edges: Uint8Array;
  length: number;
}
const OPENS = 1;
const CLOSES = 2;

/** Format characters and whatever else Unicode tells a renderer to ignore. */
export const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
/** The invisible operators of a formula: 2 times 3 is not 23. */
const OPERATOR = /[\u2061-\u2064]/;
const DASH = /[\p{Pd}\u2043\u2212]/u;
const DOUBLE_QUOTE = /["«»“”„‟‹›″‶❝❞❠⹂「」『』〝〞〟﹁﹂﹃﹄＂｢｣״]/u;
const SINGLE_QUOTE = /['`´‘’‚‛ʹʻʼʽˈ′‵❛❜❟＇׳]/u;
/** A letter or digit on the line. A superscript (`ª`, `ᵃ`, `¹`) or an enclosed one beside a name is no part of it. */
const BASE = /(?![\p{Lm}ªº])[\p{L}\p{Nd}\p{Nl}]/u;
/** What reads as another figure once decomposed: numbers that are no plain digit, superscripts and subscripts. */
const RAISED = /[\p{No}\p{Lm}ªº\u2070-\u209f]/u;

type Kind = 'skip' | 'mark' | 'space' | 'text';
/** `base`: a letter or digit that may go on in a word; for a quote, a letter, whose marks are dropped. */
type Compared = { kind: Kind; units: string; base: boolean };

/** One character as it is compared. */
function compared(c: string, folding: Folding): Compared {
  const quote = folding === 'quote';
  const as = (kind: Kind, units = c): Compared => ({ kind, units, base: BASE.test(c) && !(quote && /\p{Nd}/u.test(c)) });
  if (INVISIBLE.test(c)) return as(quote && OPERATOR.test(c) ? 'text' : 'skip');
  if (/\p{M}/u.test(c)) return as('mark');
  if (/\s/.test(c) || (c === '_' && !quote)) return as('space', ' ');
  const written = (x: string) => {
    if (DASH.test(x)) return '-';
    if (DOUBLE_QUOTE.test(x)) return '"';
    if (SINGLE_QUOTE.test(x)) return quote ? "'" : '"';
    // Case folding by way of the uppercase, which joins ß and SS, ı and I, and both sigmas.
    return x.toLowerCase().toUpperCase().toLowerCase();
  };
  const plain = written(c);
  if (plain !== c && !/\p{L}/u.test(c)) return as('text', plain);
  const form = c.normalize('NFKD');
  const another = /\s/.test(form) || (quote && (RAISED.test(c) || (/\p{Nd}/u.test(form) && !/\p{Nd}/u.test(c)) || (/\p{M}/u.test(form) && !/\p{L}/u.test(form))));
  if (another) return as('text', plain);
  const letters = form.replace(/n\p{M}*\u0303/giu, 'ñ').replace(/[\p{M}\p{Cf}]/gu, '');
  return as('text', Array.from(letters, written).join(''));
}

const known: Record<Folding, Map<number, Compared>> = { term: new Map(), quote: new Map() };

/** `text` as `folding` compares it. Linear in the text, whatever it holds. */
export function foldText(text: string, folding: Folding): Folded {
  const cache = known[folding];
  let size = text.length + 32;
  let units = new Uint16Array(size);
  let from = new Int32Array(size);
  let to = new Int32Array(size);
  let edges = new Uint8Array(size);
  let length = 0;
  const put = (written: string, begin: number, end: number, edge: number) => {
    // Some characters are compared as several: a ligature, `№`, `ß`.
    if (length + written.length > size) {
      size = Math.ceil(size * 1.5) + written.length;
      const grown = <T extends { set(from: T): void }>(old: T, bigger: T) => (bigger.set(old), bigger);
      units = grown(units, new Uint16Array(size));
      from = grown(from, new Int32Array(size));
      to = grown(to, new Int32Array(size));
      edges = grown(edges, new Uint8Array(size));
    }
    for (let k = 0; k < written.length; k++) {
      units[length] = written.charCodeAt(k);
      from[length] = begin;
      to[length] = end;
      edges[length++] = edge;
    }
  };
  // Where the units of the last character start, for the marks after it; -1 when it takes none.
  let last = -1;
  let base = false;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i) as number;
    let c = cache.get(code);
    if (!c) cache.set(code, (c = compared(String.fromCodePoint(code), folding)));
    const end = i + (code > 0xffff ? 2 : 1);
    if (c.kind === 'text') {
      // White space around a hyphen: `PF210 - 26` is `PF210-26`.
      if (folding === 'term' && c.units === '-' && length > 0 && units[length - 1] === 0x20) length--;
      last = length;
      base = c.base;
      put(c.units, i, end, c.base ? OPENS | CLOSES : 0);
    } else if (c.kind === 'space') {
      last = -1;
      if (length > 0 && units[length - 1] === 0x20) to[length - 1] = end;
      else if (length > 0 && !(folding === 'term' && units[length - 1] === 0x2d)) put(' ', i, end, 0);
    } else if (c.kind === 'mark') {
      if (last < 0 || (folding === 'quote' && !base)) {
        if (folding === 'quote') put(c.units, i, end, 0);
      } else {
        if (code === 0x303 && units[length - 1] === 0x6e) units[length - 1] = 0xf1;
        // An enclosing mark makes a symbol of its letter or digit (the emoji 1️⃣).
        const edge = /\p{Me}/u.test(c.units) ? 0 : OPENS;
        for (let k = last; k < length; k++) {
          to[k] = end;
          edges[k] = (edges[k] as number) & edge;
        }
      }
    }
    i = end;
  }
  if (length > 0 && units[length - 1] === 0x20) length--;
  return { units, from, to, edges, length };
}

/** The folded text as a string, a character for each unit. */
export const foldedString = ({ units, length }: Folded): string => new TextDecoder('utf-16le', { ignoreBOM: true }).decode(units.subarray(0, length));

/**
 * Whether a term may start or end between the units `at - 1` and `at`: not inside one character of the
 * text, nor between two letters or digits that touch. Anything else beside a name (a superscript, a
 * mark, an invisible character, a `_`) leaves it a name.
 */
export function isBoundary({ from, to, edges, length }: Folded, at: number): boolean {
  if (at <= 0 || at >= length) return true;
  if (from[at - 1] === from[at]) return false;
  return !((edges[at - 1] as number) & CLOSES && (edges[at] as number) & OPENS && to[at - 1] === from[at]);
}
