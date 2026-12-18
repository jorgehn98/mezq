import type { TrueTypeFont } from './truetype.ts';

// The subset of a font the PDF embeds (EXP-D2): every glyph keeps its id, and the outlines of the
// glyphs the PDF does not use are emptied in glyf and loca. The components of a used composite glyph
// count as used. Nothing is renumbered, so the PDF's CIDs stay the font's glyph ids; and the same
// glyphs always give the same bytes.

/** The tables a TrueType rasterizer needs: outlines, metrics and hinting. The rest (layout, names, cmap) the PDF does not use. */
const KEPT_TABLES = ['cvt ', 'fpgm', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'prep'];

/** The glyphs to keep: the ones given, .notdef, and the components of composites, transitively. */
export function glyphClosure(font: TrueTypeFont, gids: Iterable<number>): Set<number> {
  const kept = new Set<number>([0]);
  const queue = [...gids];
  for (let gid = queue.pop(); gid !== undefined; gid = queue.pop()) {
    if (kept.has(gid)) continue;
    kept.add(gid);
    for (const c of font.components(gid)) if (!kept.has(c)) queue.push(c);
  }
  return kept;
}

/** A TrueType file with only `gids` (and what they need) drawn; every other glyph is empty. loca becomes the long format. */
export function subsetTrueType(font: TrueTypeFont, gids: Iterable<number>): Uint8Array {
  const kept = glyphClosure(font, gids);
  const glyphs: Uint8Array[] = [];
  const loca = new DataView(new ArrayBuffer(4 * (font.numGlyphs + 1)));
  let offset = 0;
  for (let gid = 0; gid < font.numGlyphs; gid++) {
    loca.setUint32(4 * gid, offset);
    if (!kept.has(gid)) continue;
    const [start, end] = font.glyphRange(gid);
    const glyph = padded(font.bytes.subarray(start, end));
    glyphs.push(glyph);
    offset += glyph.length;
  }
  loca.setUint32(4 * font.numGlyphs, offset);

  const head = copy(font, 'head');
  const headView = new DataView(head.buffer);
  headView.setUint32(8, 0); // checkSumAdjustment, set once the file is whole
  headView.setInt16(50, 1); // indexToLocFormat: long

  const tables = new Map<string, Uint8Array>();
  for (const tag of KEPT_TABLES) {
    if (tag === 'glyf') tables.set(tag, concat(glyphs));
    else if (tag === 'loca') tables.set(tag, new Uint8Array(loca.buffer));
    else if (tag === 'head') tables.set(tag, head);
    else if (font.tables.has(tag)) tables.set(tag, copy(font, tag));
  }
  const file = assemble(tables);
  new DataView(file.buffer).setUint32(headOffset(file) + 8, (0xb1b0afba - checksum(file)) >>> 0);
  return file;
}

/** A table's bytes in a buffer of their own (the font's bytes may be a Buffer, whose slice() shares memory). */
const copy = (font: TrueTypeFont, tag: string): Uint8Array => {
  const entry = font.tables.get(tag);
  if (!entry) throw new Error(`subset: no ${tag} table`);
  return Uint8Array.from(font.bytes.subarray(entry.offset, entry.offset + entry.length));
};

const padded = (bytes: Uint8Array) => {
  const out = new Uint8Array((bytes.length + 3) & ~3);
  out.set(bytes);
  return out;
};

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** The sum of the big-endian 32-bit words of `bytes`, zero-padded to a word. */
function checksum(bytes: Uint8Array): number {
  const view = new DataView(padded(bytes).buffer);
  let sum = 0;
  for (let at = 0; at < view.byteLength; at += 4) sum = (sum + view.getUint32(at)) >>> 0;
  return sum;
}

/** An sfnt file: the directory, then each table in tag order, each on a 4-byte boundary. */
function assemble(tables: Map<string, Uint8Array>): Uint8Array {
  const tags = [...tables.keys()].sort();
  const power = 2 ** Math.floor(Math.log2(tags.length));
  const header = new DataView(new ArrayBuffer(12 + 16 * tags.length));
  header.setUint32(0, 0x00010000);
  header.setUint16(4, tags.length);
  header.setUint16(6, power * 16);
  header.setUint16(8, Math.log2(power));
  header.setUint16(10, tags.length * 16 - power * 16);
  const bodies: Uint8Array[] = [];
  let offset = header.byteLength;
  tags.forEach((tag, i) => {
    const body = tables.get(tag) as Uint8Array;
    const at = 12 + 16 * i;
    for (let j = 0; j < 4; j++) header.setUint8(at + j, tag.charCodeAt(j));
    header.setUint32(at + 4, checksum(body));
    header.setUint32(at + 8, offset);
    header.setUint32(at + 12, body.length);
    const p = padded(body);
    bodies.push(p);
    offset += p.length;
  });
  return concat([new Uint8Array(header.buffer), ...bodies]);
}

function headOffset(file: Uint8Array): number {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  for (let i = 0, count = view.getUint16(4); i < count; i++) {
    const at = 12 + 16 * i;
    if (view.getUint32(at) === 0x68656164) return view.getUint32(at + 8);
  }
  throw new Error('subset: no head table');
}
