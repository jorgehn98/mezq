// A reader of the TrueType tables the PDF writer needs (EXP-D2): metrics, the character map, the
// glyph outlines' places and the components of composite glyphs. It reads Mezq's own font files
// (IBM Plex, pdf/fonts/SOURCE.txt), never a customer's, and throws on anything it does not expect.

export type TableEntry = { tag: string; offset: number; length: number };

export type TrueTypeFont = {
  bytes: Uint8Array;
  /** The font's tables by tag, as its directory lists them. */
  tables: Map<string, TableEntry>;
  postScriptName: string;
  unitsPerEm: number;
  /** xMin, yMin, xMax, yMax in font units. */
  bbox: [number, number, number, number];
  ascent: number;
  descent: number;
  capHeight: number;
  italicAngle: number;
  fixedPitch: boolean;
  numGlyphs: number;
  /** The glyph of a code point, or 0 (.notdef) when the font has none. */
  glyphOf: (codePoint: number) => number;
  /** The advance width of a glyph, in font units. */
  advance: (gid: number) => number;
  /** Where a glyph's outline lies in the font's bytes: empty when start = end. */
  glyphRange: (gid: number) => [start: number, end: number];
  /** The glyphs a composite glyph is built from (none for a simple or empty glyph). */
  components: (gid: number) => number[];
};

const fail = (message: string): never => {
  throw new Error(`truetype: ${message}`);
};

export function readTrueType(bytes: Uint8Array): TrueTypeFont {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at);
  const i16 = (at: number) => view.getInt16(at);
  const u32 = (at: number) => view.getUint32(at);

  if (u32(0) !== 0x00010000) fail('not a TrueType font with glyf outlines');
  const tables = new Map<string, TableEntry>();
  for (let i = 0, count = u16(4); i < count; i++) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0);
    const entry = { tag, offset: u32(at + 8), length: u32(at + 12) };
    if (entry.offset + entry.length > bytes.length) fail(`table ${tag} beyond the file`);
    tables.set(tag, entry);
  }
  const table = (tag: string) => tables.get(tag) ?? fail(`no ${tag} table`);

  const head = table('head').offset;
  const unitsPerEm = u16(head + 18);
  const bbox: [number, number, number, number] = [i16(head + 36), i16(head + 38), i16(head + 40), i16(head + 42)];
  const longLoca = i16(head + 50) === 1;
  const hhea = table('hhea').offset;
  const numberOfHMetrics = u16(hhea + 34);
  const numGlyphs = u16(table('maxp').offset + 4);
  const post = table('post').offset;
  const os2 = table('OS/2').offset;
  const hmtx = table('hmtx').offset;
  const loca = table('loca').offset;
  const glyf = table('glyf');

  const advance = (gid: number) => u16(hmtx + 4 * Math.min(gid, numberOfHMetrics - 1));
  const locaAt = (i: number) => (longLoca ? u32(loca + 4 * i) : 2 * u16(loca + 2 * i));
  const glyphRange = (gid: number): [number, number] => {
    if (!Number.isInteger(gid) || gid < 0 || gid >= numGlyphs) fail(`glyph ${gid} out of range`);
    const start = locaAt(gid);
    const end = locaAt(gid + 1);
    if (end < start || end > glyf.length) fail(`glyph ${gid} has a bad location`);
    return [glyf.offset + start, glyf.offset + end];
  };
  const components = (gid: number): number[] => {
    const [start, end] = glyphRange(gid);
    if (end === start || i16(start) >= 0) return [];
    const out: number[] = [];
    let at = start + 10;
    for (;;) {
      const flags = u16(at);
      out.push(u16(at + 2));
      at += 4 + (flags & 0x0001 ? 4 : 2) + (flags & 0x0008 ? 2 : flags & 0x0040 ? 4 : flags & 0x0080 ? 8 : 0);
      if (!(flags & 0x0020)) return out;
      if (at >= end) fail(`glyph ${gid} has a truncated component list`);
    }
  };

  return {
    bytes,
    tables,
    postScriptName: readPostScriptName(view, table('name').offset),
    unitsPerEm,
    bbox,
    ascent: i16(hhea + 4),
    descent: i16(hhea + 6),
    capHeight: u16(os2) >= 2 ? i16(os2 + 88) : bbox[3],
    italicAngle: view.getInt32(post + 4) / 65536,
    fixedPitch: u32(post + 12) !== 0,
    numGlyphs,
    glyphOf: readCmap(view, table('cmap').offset),
    advance,
    glyphRange,
    components,
  };
}

/** The Unicode map of the font: a format 12 subtable when it has one, else format 4. */
function readCmap(view: DataView, cmap: number): (codePoint: number) => number {
  const u16 = (at: number) => view.getUint16(at);
  const u32 = (at: number) => view.getUint32(at);
  const subtables: { format: number; at: number }[] = [];
  for (let i = 0, count = u16(cmap + 2); i < count; i++) {
    const platform = u16(cmap + 4 + i * 8);
    const encoding = u16(cmap + 6 + i * 8);
    const at = cmap + u32(cmap + 8 + i * 8);
    if (platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))) subtables.push({ format: u16(at), at });
  }
  const map = new Map<number, number>();
  const twelve = subtables.find((s) => s.format === 12);
  const four = subtables.find((s) => s.format === 4);
  if (twelve) {
    for (let g = 0, groups = u32(twelve.at + 12); g < groups; g++) {
      const at = twelve.at + 16 + g * 12;
      const [first, last, glyph] = [u32(at), u32(at + 4), u32(at + 8)];
      for (let c = first; c <= last; c++) map.set(c, glyph + c - first);
    }
  } else if (four) {
    const segments = u16(four.at + 6) / 2;
    const ends = four.at + 14;
    const starts = ends + 2 * segments + 2;
    const deltas = starts + 2 * segments;
    const offsets = deltas + 2 * segments;
    for (let s = 0; s < segments; s++) {
      const [first, last, delta, offset] = [u16(starts + 2 * s), u16(ends + 2 * s), u16(deltas + 2 * s), u16(offsets + 2 * s)];
      for (let c = first; c <= last && c !== 0xffff; c++) {
        const glyph = offset === 0 ? c : u16(offsets + 2 * s + offset + 2 * (c - first));
        if (glyph !== 0) map.set(c, (glyph + delta) & 0xffff);
      }
    }
  } else {
    fail('no Unicode cmap of format 4 or 12');
  }
  return (codePoint) => map.get(codePoint) ?? 0;
}

/** The PostScript name (name ID 6), from its Windows Unicode record. */
function readPostScriptName(view: DataView, name: number): string {
  const count = view.getUint16(name + 2);
  const strings = name + view.getUint16(name + 4);
  for (let i = 0; i < count; i++) {
    const at = name + 6 + i * 12;
    if (view.getUint16(at) === 3 && view.getUint16(at + 2) === 1 && view.getUint16(at + 6) === 6) {
      const [length, offset] = [view.getUint16(at + 8), view.getUint16(at + 10)];
      let out = '';
      for (let j = 0; j < length; j += 2) out += String.fromCharCode(view.getUint16(strings + offset + j));
      if (/^[\x21-\x7e]+$/.test(out) && !/[()<>[\]{}/%]/.test(out)) return out;
    }
  }
  return fail('no usable PostScript name');
}
