import type { TrueTypeFont } from './truetype.ts';

// Text as glyph ids (EXP-D1, EXP-D2). Every string reaches the page as the hex of its CIDs, so no
// text can inject operators or strings. A CID is the glyph id, except for a character whose glyph
// another character already took (a no-break space, which shares the space's outline) and for one
// the font has no glyph for: those get a CID of their own past the font's glyphs, mapped to their
// glyph (or .notdef) by CIDToGIDMap. So each CID has one character in ToUnicode and the extracted
// text is the exact text, also for a character drawn as .notdef, which in addition goes inside an
// ActualText span and is counted in `missing`.

/** A piece of a line in one font: the hex of its CIDs and, for a character without a glyph, the character. */
export type Segment = { hex: string; actualText: string | null };

const MAX_CID = 0xffff;

export class FontUse {
  readonly font: TrueTypeFont;
  /** The resource name the pages use (`F1`). */
  readonly resource: string;
  /** Occurrences drawn as .notdef. */
  missing = 0;
  readonly #cidOf = new Map<string, number>();
  readonly #textOf = new Map<number, string>();
  readonly #glyphOf = new Map<number, number>();
  #nextCid: number;

  constructor(font: TrueTypeFont, resource: string) {
    this.font = font;
    this.resource = resource;
    this.#nextCid = font.numGlyphs;
  }

  /** The width of `text` at `size` points, without drawing it. */
  width(text: string, size: number): number {
    let units = 0;
    for (const char of text) units += this.font.advance(this.font.glyphOf(char.codePointAt(0) as number));
    return (units * size) / this.font.unitsPerEm;
  }

  /** `text` as the segments to show; each character is registered for the font's subset, widths and ToUnicode. */
  encode(text: string): Segment[] {
    const out: Segment[] = [];
    let hex = '';
    for (const char of text) {
      const gid = this.font.glyphOf(char.codePointAt(0) as number);
      const cid = this.#cid(char, gid);
      const code = cid.toString(16).toUpperCase().padStart(4, '0');
      if (gid !== 0) {
        hex += code;
        continue;
      }
      this.missing++;
      if (hex) out.push({ hex, actualText: null });
      out.push({ hex: code, actualText: char });
      hex = '';
    }
    if (hex) out.push({ hex, actualText: null });
    return out;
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
    let cid = gid;
    if (gid === 0 || this.#textOf.has(gid)) {
      if (this.#nextCid > MAX_CID) throw new Error('text: more distinct characters than CIDs');
      cid = this.#nextCid++;
    }
    this.#cidOf.set(char, cid);
    this.#textOf.set(cid, char);
    this.#glyphOf.set(cid, gid);
    return cid;
  }
}
