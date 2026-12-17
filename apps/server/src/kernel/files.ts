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
  /** An entry that is itself an archive or an OLE2 file, whose own members clamd may not scan whole. */
  | 'zip_nested';

export class ZipError extends Error {
  readonly code: ZipErrorCode;

  constructor(code: ZipErrorCode) {
    super(code);
    this.name = 'ZipError';
    this.code = code;
  }
}

/**
 * The largest entry openZip accepts: clamd's MaxFileSize (infra/clamav/clamd.conf). ClamAV trims a
 * larger archive member to that size and scans only its head without alerting, so nothing larger
 * may pass.
 */
export const MAX_ZIP_ENTRY_BYTES = 100 * 1024 * 1024;

export interface ZipLimits {
  maxEntries: number;
  /** Largest uncompressed size of one entry; at most MAX_ZIP_ENTRY_BYTES. */
  maxEntryBytes: number;
  /** Largest sum of the uncompressed sizes of every entry. */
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
const OLE2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const NESTED_ZIP = [0x04034b50, EOCD, DESCRIPTOR];
const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Reads `bytes` as a ZIP archive and verifies all of it before anything reads an entry: one end
 * record, a central directory consumed exactly, and entries laid end to end from the first byte to
 * the directory (no bytes outside them, no overlaps), each agreeing with its local header or data
 * descriptor on name, method, encryption, CRC and sizes. Then every entry is inflated, bounded by
 * its declared size, and checked against its CRC; one that is itself an archive or OLE2 file is
 * refused. Anything ambiguous, ZIP64 or past `limits` is refused too: different parsers must not
 * be able to see different contents.
 */
export function openZip(bytes: Uint8Array, limits: ZipLimits): ZipArchive {
  if (limits.maxEntryBytes > MAX_ZIP_ENTRY_BYTES) throw new TypeError('maxEntryBytes is above MAX_ZIP_ENTRY_BYTES');
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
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
  if (count > limits.maxEntries) throw new ZipError('zip_too_large');
  if (directoryOffset + directorySize !== end) throw malformed();

  const entries: Located[] = [];
  const names = new Set<string>();
  let total = 0;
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
    if (size > limits.maxEntryBytes) throw new ZipError('zip_too_large');
    total += size;
    if (total > limits.maxTotalBytes) throw new ZipError('zip_too_large');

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
  for (const entry of entries) {
    const head = inflate(entry).subarray(0, 8);
    if ((head.length >= 4 && NESTED_ZIP.includes(head.readUInt32LE(0))) || head.equals(OLE2)) throw new ZipError('zip_nested');
  }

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
