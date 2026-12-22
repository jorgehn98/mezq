import { crc32, inflateRawSync } from 'node:zlib';

/**
 * What uploaded bytes are, before any parser reads them (decisions 0005 and 0014): the format from
 * the first bytes, and a ZIP reader that bounds what every entry may inflate to. Everything here
 * refuses what it does not fully understand.
 */

/** How many leading bytes sniff() looks at. */
export const SNIFF_BYTES = 4096;

export type SniffedFormat = 'pdf' | 'zip' | 'text';

const PDF = Buffer.from('%PDF-');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
// C0 controls other than tab, line feed, form feed and carriage return; and DEL.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/;

/**
 * The format the leading bytes announce: a PDF header, a ZIP local file header (DOCX is ZIP), or
 * UTF-8 text without control characters. Anything else, OLE2 (legacy Word, encrypted Office files)
 * included, is null. Only the first SNIFF_BYTES count, so text is confirmed again when extracted.
 */
export function sniff(head: Uint8Array): SniffedFormat | null {
  const bytes = Buffer.from(head.buffer, head.byteOffset, Math.min(head.length, SNIFF_BYTES));
  if (bytes.length >= PDF.length && bytes.subarray(0, PDF.length).equals(PDF)) return 'pdf';
  if (bytes.length >= ZIP.length && bytes.subarray(0, ZIP.length).equals(ZIP)) return 'zip';
  if (bytes.length === 0) return null;
  try {
    // `stream` lets a character cut at the end of the head through; anything else invalid throws.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    return CONTROL.test(text) ? null : 'text';
  } catch {
    return null;
  }
}

export type ZipErrorCode =
  /** Not a well-formed archive, or one whose parts disagree (sizes, names, checksums, overlaps, gaps). */
  | 'zip_malformed'
  /** ZIP64, multi-disk, or a compression method other than stored and deflate. */
  | 'zip_unsupported'
  | 'zip_encrypted'
  /** More entries, or larger ones, than the limits allow. */
  | 'zip_too_large'
  /** Archives nested deeper than MAX_ZIP_NESTING. */
  | 'zip_nested'
  /** A part of a type outside the allowed list (another compressor, an archive with bytes before it…). */
  | 'zip_part_refused';

export class ZipError extends Error {
  readonly code: ZipErrorCode;

  constructor(code: ZipErrorCode) {
    super(code);
    this.name = 'ZipError';
    this.code = code;
  }
}

/**
 * The ceilings of ZipLimits, from infra/clamav/clamd.conf, so that clamd scans whole whatever
 * openZip accepts. MaxFileSize: ClamAV trims a larger archive member and scans only its head
 * without alerting. MaxScanSize and MaxFiles: the totals across every nested level.
 */
export const MAX_ZIP_ENTRY_BYTES = 100 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 400 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 10_000;
/** How deep archives may nest inside the uploaded one: a chart's workbook inside a DOCX is 1. */
export const MAX_ZIP_NESTING = 2;

export interface ZipLimits {
  /** Entries across every nested level; at most MAX_ZIP_ENTRIES. */
  maxEntries: number;
  /** Largest uncompressed size of one entry, at any level; at most MAX_ZIP_ENTRY_BYTES. */
  maxEntryBytes: number;
  /** Largest sum of the uncompressed sizes of every entry, at every level; at most MAX_ZIP_TOTAL_BYTES. */
  maxTotalBytes: number;
}

export interface ZipEntry {
  name: string;
  /** Uncompressed size, as the central directory declares it and openZip verified. */
  size: number;
}

export interface ZipArchive {
  readonly entries: readonly ZipEntry[];
  /** The entry's bytes, inflated again within its verified size. */
  read(name: string): Buffer;
}

interface Located extends ZipEntry {
  method: number;
  crc: number;
  compressedSize: number;
  headerOffset: number;
  dataStart: number;
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const DESCRIPTOR = 0x08074b50;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
// Bit 0: encrypted; bit 6: strong encryption; bit 13: encrypted central directory.
const ENCRYPTED = 0x2041;
const HAS_DESCRIPTOR = 0x0008;
const ZIP64_EXTRA = 0x0001;
const utf8 = new TextDecoder('utf-8', { fatal: true });

type Part = 'zip' | 'ole2' | 'xml' | 'image' | 'font';
const starts = (data: Buffer, at: number, bytes: number[]) => data.length >= at + bytes.length && bytes.every((b, i) => data[at + i] === b);
const isFont = (d: Buffer) => starts(d, 0, [0, 1, 0, 0]) || starts(d, 0, [0x4f, 0x54, 0x54, 0x4f]) || starts(d, 0, [0x74, 0x72, 0x75, 0x65]) || starts(d, 0, [0x74, 0x74, 0x63, 0x66]); // TrueType, OpenType, Apple TrueType, collection
const GUID = /\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?/gi;
const WHOLE_GUID = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i;
// A fontKey attribute under any namespace prefix, in single or double quotes, spaces around '='.
const FONT_KEY = /[\s<](?:[A-Za-z_][\w.-]*:)?fontKey\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
/** Most distinct keys an archive's font tables may hold: each is tried on every obfuscated font. */
const MAX_FONT_KEYS = 64;
/** A GUID as the 16 bytes of its key: its 32 hex digits, without braces or dashes. */
const keyHex = (guid: string) => guid.replace(/[{}-]/g, '').toLowerCase();

/** The distinct, whole-GUID font keys of `tables` (fontTable.xml parts); past MAX_FONT_KEYS, zip_too_large. */
function fontKeysIn(tables: readonly string[]): string[] {
  const keys = new Set<string>();
  for (const xml of tables) {
    for (const m of xml.matchAll(FONT_KEY)) {
      const value = (m[1] ?? m[2] ?? '').trim();
      if (WHOLE_GUID.test(value)) keys.add(keyHex(value));
    }
  }
  if (keys.size > MAX_FONT_KEYS) throw new ZipError('zip_too_large');
  return [...keys];
}

/**
 * Whether an obfuscated font (.odttf, ECMA-376 Part 1, 17.8.1) is one: its first 32 bytes XOR the
 * key's 16 bytes (the GUID's hex digits read as bytes, in reverse order) must give a font signature.
 * The key is the GUID in the part's name, or one of the w:fontKey GUIDs of the archive's font
 * tables, where Word keeps it.
 */
function isObfuscatedFont(data: Buffer, name: string, fontKeys: readonly string[]): boolean {
  if (data.length < 32) return false;
  const keys = new Set([...[...name.matchAll(GUID)].map((m) => keyHex(m[0])), ...fontKeys]);
  return [...keys].some((hex) => {
    const key = Buffer.from(hex, 'hex').reverse();
    const head = Buffer.from(data.subarray(0, 32));
    for (let i = 0; i < 32; i++) head[i] = (head[i] as number) ^ (key[i % 16] as number);
    return isFont(head);
  });
}

/** Text a parser reads as XML: UTF-8 throughout, without the control characters sniff refuses. */
export function isXml(data: Buffer): boolean {
  if (!/^(?:\xef\xbb\xbf)?[ \t\r\n]*</.test(data.subarray(0, 64).toString('latin1'))) return false;
  try {
    return !CONTROL.test(utf8.decode(data));
  } catch {
    return false;
  }
}

const PART_TYPES: [Part, (data: Buffer, name: string, fontKeys: readonly string[]) => boolean][] = [
  // An archive counts only with its first local header at byte 0; one with bytes before is refused.
  ['zip', (d) => starts(d, 0, [0x50, 0x4b, 0x03, 0x04])],
  ['ole2', (d) => starts(d, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
  // UTF-8 XML: an optional byte order mark and white space, then '<', and valid text throughout.
  ['xml', (d) => isXml(d)],
  ['image', (d) => starts(d, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], // PNG
  ['image', (d) => starts(d, 0, [0xff, 0xd8, 0xff])], // JPEG
  ['image', (d) => starts(d, 0, [0x47, 0x49, 0x46, 0x38])], // GIF
  ['image', (d) => starts(d, 0, [1, 0, 0, 0]) && starts(d, 40, [0x20, 0x45, 0x4d, 0x46])], // EMF
  ['image', (d) => starts(d, 0, [0xd7, 0xcd, 0xc6, 0x9a]) || starts(d, 0, [1, 0, 9, 0]) || starts(d, 0, [2, 0, 9, 0])], // WMF
  ['font', (d) => isFont(d)],
  ['font', (d, name, keys) => name.toLowerCase().endsWith('.odttf') && isObfuscatedFont(d, name, keys)],
];
const partOf = (data: Buffer, name: string, fontKeys: readonly string[]): Part | undefined =>
  PART_TYPES.find(([, test]) => test(data, name, fontKeys))?.[0];

/** What every level of one openZip call may still use. */
interface Budget {
  entries: number;
  bytes: number;
}

/**
 * Reads `bytes` as a ZIP archive (DOCX and other OOXML) and verifies all of it before anything
 * reads an entry: one end record, a central directory consumed exactly, and entries laid end to end
 * from the first byte to the directory (no bytes outside them, no overlaps), each agreeing with its
 * local header or data descriptor on name, method, encryption, CRC and sizes. Then every entry is
 * inflated, bounded by its declared size, checked against its CRC and sniffed: XML, PNG, JPEG, GIF,
 * EMF, WMF, fonts, OLE2 (which clamd scans whole, flagging macros) and nested ZIP/OOXML (a chart's
 * workbook), which is verified the same way down to MAX_ZIP_NESTING with the same budget. Anything
 * else (another compressor, an archive with bytes before it, an unknown binary), anything ambiguous,
 * ZIP64 or past `limits` is refused: different parsers must not see different contents, and clamd
 * must be able to scan every byte whole.
 *
 * Inflation is synchronous and can take seconds on a large archive: call it only inside a task of
 * runIsolated() (isolate.ts), never on the server's event loop.
 */
export function openZip(bytes: Uint8Array, limits: ZipLimits): ZipArchive {
  if (limits.maxEntryBytes > MAX_ZIP_ENTRY_BYTES || limits.maxTotalBytes > MAX_ZIP_TOTAL_BYTES || limits.maxEntries > MAX_ZIP_ENTRIES) {
    throw new TypeError('ZipLimits above what clamd scans whole');
  }
  const budget: Budget = { entries: limits.maxEntries, bytes: limits.maxTotalBytes };
  const { entries, inflate } = verify(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), limits.maxEntryBytes, budget, 0);
  const located = new Map(entries.map((e) => [e.name, e]));
  return {
    entries: entries.map(({ name, size }) => ({ name, size })),
    read(name) {
      const entry = located.get(name);
      if (!entry) throw new TypeError('no such entry');
      return inflate(entry);
    },
  };
}

/** Verifies one archive and the archives nested in it, spending `budget`. */
function verify(buf: Buffer, maxEntryBytes: number, budget: Budget, depth: number): { entries: Located[]; inflate: (entry: Located) => Buffer } {
  const malformed = () => new ZipError('zip_malformed');
  const u16 = (at: number) => {
    if (at < 0 || at + 2 > buf.length) throw malformed();
    return buf.readUInt16LE(at);
  };
  const u32 = (at: number) => {
    if (at < 0 || at + 4 > buf.length) throw malformed();
    return buf.readUInt32LE(at);
  };
  /** Throws zip_unsupported when an extra field block holds a ZIP64 field. */
  const noZip64 = (start: number, length: number) => {
    for (let at = start; at + 4 <= start + length; at += 4 + u16(at + 2)) {
      if (u16(at) === ZIP64_EXTRA) throw new ZipError('zip_unsupported');
    }
  };

  // The end record: the last 22 bytes plus a comment that must end the file and hold no other one.
  let end = -1;
  for (let at = buf.length - 22; at >= Math.max(0, buf.length - 22 - MAX16); at--) {
    if (buf.readUInt32LE(at) === EOCD && at + 22 + buf.readUInt16LE(at + 20) === buf.length) {
      end = at;
      break;
    }
  }
  if (end < 0) throw malformed();
  if (buf.subarray(end + 22).includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))) throw malformed();
  if (end >= 20 && buf.readUInt32LE(end - 20) === ZIP64_LOCATOR) throw new ZipError('zip_unsupported');
  const count = u16(end + 10);
  const directorySize = u32(end + 12);
  const directoryOffset = u32(end + 16);
  if (u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 8) !== count) throw new ZipError('zip_unsupported');
  if (count === MAX16 || directorySize === MAX32 || directoryOffset === MAX32) throw new ZipError('zip_unsupported');
  if (count > budget.entries) throw new ZipError('zip_too_large');
  budget.entries -= count;
  if (directoryOffset + directorySize !== end) throw malformed();

  const entries: Located[] = [];
  const names = new Set<string>();
  let at = directoryOffset;
  for (let i = 0; i < count; i++) {
    if (u32(at) !== CENTRAL) throw malformed();
    const flags = u16(at + 8);
    const method = u16(at + 10);
    const crc = u32(at + 16);
    const compressedSize = u32(at + 20);
    const size = u32(at + 24);
    const nameLength = u16(at + 28);
    const extraLength = u16(at + 30);
    const next = at + 46 + nameLength + extraLength + u16(at + 32);
    const headerOffset = u32(at + 42);
    if (next > end) throw malformed();
    if (flags & ENCRYPTED) throw new ZipError('zip_encrypted');
    if (compressedSize === MAX32 || size === MAX32 || headerOffset === MAX32 || u16(at + 34) !== 0) throw new ZipError('zip_unsupported');
    noZip64(at + 46 + nameLength, extraLength);
    if (method !== 0 && method !== 8) throw new ZipError('zip_unsupported');
    // A stored entry's end is known only from the directory: with a descriptor it is ambiguous.
    if (method === 0 && (compressedSize !== size || flags & HAS_DESCRIPTOR)) throw malformed();
    const nameBytes = buf.subarray(at + 46, at + 46 + nameLength);
    let name: string;
    try {
      name = utf8.decode(nameBytes);
    } catch {
      throw malformed();
    }
    const key = name.toLowerCase();
    if (name === '' || names.has(key)) throw malformed();
    names.add(key);
    if (size > maxEntryBytes || size > budget.bytes) throw new ZipError('zip_too_large');
    budget.bytes -= size;

    // The local header says the same as the directory; with a descriptor, its sizes may be zero.
    if (u32(headerOffset) !== LOCAL) throw malformed();
    const localFlags = u16(headerOffset + 6);
    if (localFlags & ENCRYPTED) throw new ZipError('zip_encrypted');
    if ((localFlags & HAS_DESCRIPTOR) !== (flags & HAS_DESCRIPTOR) || u16(headerOffset + 8) !== method) throw malformed();
    const localSizes = [u32(headerOffset + 14), u32(headerOffset + 18), u32(headerOffset + 22)];
    const sizes = [crc, compressedSize, size];
    const zeros = localSizes.every((v) => v === 0);
    if (!localSizes.every((v, j) => v === sizes[j]) && !(flags & HAS_DESCRIPTOR && zeros)) throw malformed();
    const localNameLength = u16(headerOffset + 26);
    const localExtraLength = u16(headerOffset + 28);
    if (!buf.subarray(headerOffset + 30, headerOffset + 30 + localNameLength).equals(nameBytes)) throw malformed();
    noZip64(headerOffset + 30 + localNameLength, localExtraLength);
    const dataStart = headerOffset + 30 + localNameLength + localExtraLength;
    entries.push({ name, size, method, crc, compressedSize, headerOffset, dataStart });
    at = next;
  }
  if (at !== end) throw malformed();

  // Entries laid end to end from byte 0 to the directory: nothing outside them, nothing shared.
  let cursor = 0;
  for (const e of [...entries].sort((x, y) => x.headerOffset - y.headerOffset)) {
    if (e.headerOffset !== cursor) throw malformed();
    cursor = e.dataStart + e.compressedSize;
    if (cursor > directoryOffset) throw malformed();
    if (u16(e.headerOffset + 6) & HAS_DESCRIPTOR) {
      const signed = cursor + 16 <= directoryOffset && u32(cursor) === DESCRIPTOR;
      const fields = signed ? cursor + 4 : cursor;
      if (u32(fields) !== e.crc || u32(fields + 4) !== e.compressedSize || u32(fields + 8) !== e.size) throw malformed();
      cursor = fields + 12;
    }
  }
  if (cursor !== directoryOffset) throw malformed();

  const inflate = (entry: Located): Buffer => {
    const data = buf.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
    let out: Buffer;
    try {
      // One byte past the declared size is enough to tell that an entry lied about it.
      out = entry.method === 0 ? Buffer.from(data) : inflateRawSync(data, { maxOutputLength: Math.max(entry.size, 1) + 1 });
    } catch {
      throw malformed();
    }
    if (out.length !== entry.size || crc32(out) !== entry.crc) throw malformed();
    return out;
  };
  // Word keeps the keys of obfuscated fonts in its font table (w:fontKey).
  const fontKeys = fontKeysIn(entries.filter((e) => e.name.toLowerCase().endsWith('fonttable.xml')).map((e) => inflate(e).toString('utf8')));
  for (const entry of entries) {
    // Every entry is inflated and checked, also one declared empty; only a truly empty one has no type.
    const data = inflate(entry);
    if (data.length === 0) continue;
    const part = partOf(data, entry.name, fontKeys);
    if (part === undefined) throw new ZipError('zip_part_refused');
    if (part === 'zip') {
      if (depth >= MAX_ZIP_NESTING) throw new ZipError('zip_nested');
      verify(data, maxEntryBytes, budget, depth + 1);
    }
  }
  return { entries, inflate };
}
