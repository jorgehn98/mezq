import { SymbolUse } from './symbols.ts';
import type { TrueTypeFont } from './truetype.ts';

// Text as glyph ids (EXP-D1, EXP-D2). Every string reaches the page as the hex of its CIDs, so no
// text can inject operators or strings. A character the font has no glyph for and Mezq draws itself
// (symbols.ts) goes in the font's companion of symbols. A CID is the glyph id, except for a character whose glyph
// another character already took and for one without a glyph anywhere: those get a CID of their
// own past the font's glyphs, mapped by CIDToGIDMap to their glyph or, without one, to the font's
// U+FFFD replacement glyph, a real and visible one: no CID ever shows .notdef (GID 0), which PDF/A-2
// forbids. Each CID has one character in ToUnicode, so the extracted text keeps them. Past
// MAX_DISTINCT_MISSING distinct characters without a glyph, the rest share one substitute CID whose
// ToUnicode is U+FFFD: a valid revision always gets its report. A string with a character without a glyph, a format character
// (Cf) or right-to-left text is shown inside one ActualText span holding the original whole: text
// extractors that read ToUnicode alone (pdf.js) may drop format characters and reorder
// right-to-left text, and substituted characters only survive there.

/** Distinct characters without a glyph that get a CID of their own, per font. */
export const MAX_DISTINCT_MISSING = 4096;
const SUBSTITUTE = '\uFFFD';
const FORMAT = /\p{Cf}/u;
/** Unicode's right-to-left blocks: Hebrew to Arabic Extended, the presentation forms (up to the last letter: U+FEFF is the byte order mark, a format character), and the SMP's right-to-left area. */
const RIGHT_TO_LEFT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/** A string as shown: the hex of its codes, a stretch for each font it takes (this one, or its symbols), and, when it needs one, its ActualText. */
export type Shown = { stretches: { resource: string; hex: string }[]; actualText: string | null };

export class FontUse {
  readonly font: TrueTypeFont;
  /** The resource name the pages use (`F1`). */
  readonly resource: string;
  /** The symbols this face lacks and Mezq draws. */
  readonly symbols: SymbolUse;
  /** Occurrences of characters without a glyph, here or among the symbols, drawn with its replacement glyph. */
  missing = 0;
  /** Of those, occurrences past MAX_DISTINCT_MISSING, extracted as U+FFFD. */
  substituted = 0;
  /** Occurrences of format characters (Cf), which text extractors may drop. */
  formats = 0;
  /** Occurrences of right-to-left characters, which text extractors may give in visual order. */
  rightToLeft = 0;
  readonly #cidOf = new Map<string, number>();
  readonly #textOf = new Map<number, string>();
  readonly #glyphOf = new Map<number, number>();
  #nextCid: number;
  #distinctMissing = 0;
  #substitute: number | undefined;
  /** The glyph drawn for a character without one: U+FFFD (IBM Plex has it in all three faces), else `?`. */
  readonly #replacement: number;

  constructor(font: TrueTypeFont, resource: string) {
    this.font = font;
    this.resource = resource;
    this.symbols = new SymbolUse(font, `${resource}s`);
    this.#nextCid = font.numGlyphs;
    this.#replacement = font.glyphOf(0xfffd) || font.glyphOf(0x3f);
    if (this.#replacement === 0) throw new Error(`text: ${font.postScriptName} has no glyph for U+FFFD or ?`);
  }

  /** The width of `text` at `size` points, without drawing it. */
  width(text: string, size: number): number {
    let units = 0;
    for (const char of text) {
      const gid = this.font.glyphOf(char.codePointAt(0) as number);
      const symbol = gid === 0 ? this.symbols.glyph(char) : undefined;
      units += symbol ? (symbol.advance * this.font.unitsPerEm) / 1000 : this.font.advance(gid || this.#replacement);
    }
    return (units * size) / this.font.unitsPerEm;
  }

  /** `text` as shown; each character is registered for the font's subset, widths and ToUnicode. */
  encode(text: string): Shown {
    const stretches: Shown['stretches'] = [];
    const show = (resource: string, hex: string) => {
      const last = stretches.at(-1);
      if (last?.resource === resource) last.hex += hex;
      else stretches.push({ resource, hex });
    };
    let special = false;
    for (const char of text) {
      const gid = this.font.glyphOf(char.codePointAt(0) as number);
      if (gid === 0 && this.symbols.glyph(char)) {
        show(this.symbols.resource, this.symbols.code(char).toString(16).toUpperCase().padStart(2, '0'));
        continue;
      }
      if (gid === 0) this.missing++;
      const format = FORMAT.test(char);
      const rtl = RIGHT_TO_LEFT.test(char);
      if (format) this.formats++;
      if (rtl) this.rightToLeft++;
      if (gid === 0 || format || rtl) special = true;
      show(this.resource, this.#cid(char, gid).toString(16).toUpperCase().padStart(4, '0'));
    }
    return { stretches, actualText: special ? text : null };
  }

  get used(): boolean {
    return this.#textOf.size > 0;
  }

  /** Every CID drawn, ascending, with its glyph and its character. */
  cids(): { cid: number; gid: number; text: string }[] {
    return [...this.#textOf.entries()].sort(([a], [b]) => a - b).map(([cid, text]) => ({ cid, gid: this.#glyphOf.get(cid) as number, text }));
  }

  /** Whether some CID is not its glyph id, so the font needs a CIDToGIDMap stream instead of /Identity. */
  get remapped(): boolean {
    return this.#nextCid > this.font.numGlyphs;
  }

  #cid(char: string, gid: number): number {
    const known = this.#cidOf.get(char);
    if (known !== undefined) return known;
    if (gid !== 0 && !this.#textOf.has(gid)) return this.#register(char, gid, gid);
    if (gid === 0 && this.#distinctMissing >= MAX_DISTINCT_MISSING) {
      this.substituted++;
      this.#substitute ??= this.#register(null, this.#nextCid++, this.#replacement);
      return this.#substitute;
    }
    if (gid === 0) this.#distinctMissing++;
    // At most numGlyphs + MAX_DISTINCT_MISSING + 1 CIDs, plus one per character sharing a glyph:
    // far under 0xFFFF for IBM Plex (about 1 200 glyphs, none shared in its cmap).
    return this.#register(char, this.#nextCid++, gid || this.#replacement);
  }

  /** A CID for `char` (null: the substitute, which no character owns). */
  #register(char: string | null, cid: number, gid: number): number {
    if (char !== null) this.#cidOf.set(char, cid);
    this.#textOf.set(cid, char ?? SUBSTITUTE);
    this.#glyphOf.set(cid, gid);
    return cid;
  }
}
