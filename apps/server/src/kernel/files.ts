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
  /** Not a well-formed archive, or one whose parts disagree (sizes, names, checksums, overlaps). */
  | 'zip_malformed'
  /** ZIP64, multi-disk, or a compression method other than stored and deflate. */
  | 'zip_unsupported'
  | 'zip_encrypted'
  /** More entries, or larger ones, than the limits allow. */
  | 'zip_too_large';

export class ZipError extends Error {
  readonly code: ZipErrorCode;

  constructor(code: ZipErrorCode) {
    super(code);
    this.name = 'ZipError';
    this.code = code;
  }
}

export interface ZipLimits {
  maxEntries: number;
  /** Largest uncompressed size of one entry. */
  maxEntryBytes: number;
  /** Largest sum of the uncompressed sizes of every entry. */
  maxTotalBytes: number;
}

export interface ZipEntry {
  name: string;
  /** Uncompressed size, as the central directory declares it and read() enforces. */
  size: number;
}

export interface ZipArchive {
  readonly entries: readonly ZipEntry[];
  /**
   * The entry's bytes. Inflation stops at the declared size, so a lying entry costs no more memory
   * than it declared; one that inflates to anything else, or fails its CRC, is zip_malformed.
   */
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
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Reads the central directory of `bytes` and checks it against `limits` before inflating anything.
 * Every entry must match its local header, and no two entries may share bytes: overlapping entries
 * are how non-recursive ZIP bombs reach huge sizes from a small file.
 */
export function openZip(bytes: Uint8Array, limits: ZipLimits): ZipArchive {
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

  // The end record sits in the last 22 bytes plus at most a 64 KiB comment, which must end the file.
  let end = -1;
  for (let at = buf.length - 22; at >= Math.max(0, buf.length - 22 - MAX16); at--) {
    if (buf.readUInt32LE(at) === EOCD && at + 22 + buf.readUInt16LE(at + 20) === buf.length) {
      end = at;
      break;
    }
  }
  if (end < 0) throw malformed();
  const count = u16(end + 10);
  const directorySize = u32(end + 12);
  const directoryOffset = u32(end + 16);
  if (u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 8) !== count) throw new ZipError('zip_unsupported');
  if (count === MAX16 || directorySize === MAX32 || directoryOffset === MAX32) throw new ZipError('zip_unsupported');
  if (count > limits.maxEntries) throw new ZipError('zip_too_large');
  if (directoryOffset + directorySize > end) throw malformed();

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
    const next = at + 46 + nameLength + u16(at + 30) + u16(at + 32);
    const headerOffset = u32(at + 42);
    // Bit 0: encrypted; bit 6: strong encryption; bit 13: encrypted central directory.
    if (flags & 0x2041) throw new ZipError('zip_encrypted');
    if (compressedSize === MAX32 || size === MAX32 || headerOffset === MAX32) throw new ZipError('zip_unsupported');
    if (method !== 0 && method !== 8) throw new ZipError('zip_unsupported');
    if (method === 0 && compressedSize !== size) throw malformed();
    if (next > directoryOffset + directorySize) throw malformed();
    let name: string;
    try {
      name = utf8.decode(buf.subarray(at + 46, at + 46 + nameLength));
    } catch {
      throw malformed();
    }
    if (name === '' || names.has(name)) throw malformed();
    names.add(name);
    if (size > limits.maxEntryBytes) throw new ZipError('zip_too_large');
    total += size;
    if (total > limits.maxTotalBytes) throw new ZipError('zip_too_large');

    // The local header must name the same entry; its sizes may be zero (data descriptor), so the
    // central directory's are the ones that count.
    if (u32(headerOffset) !== LOCAL) throw malformed();
    const localNameLength = u16(headerOffset + 26);
    if (!buf.subarray(headerOffset + 30, headerOffset + 30 + localNameLength).equals(buf.subarray(at + 46, at + 46 + nameLength))) {
      throw malformed();
    }
    const dataStart = headerOffset + 30 + localNameLength + u16(headerOffset + 28);
    if (dataStart + compressedSize > directoryOffset) throw malformed();
    entries.push({ name, size, method, crc, compressedSize, headerOffset, dataStart });
    at = next;
  }

  const byOffset = [...entries].sort((a, b) => a.headerOffset - b.headerOffset);
  for (let i = 1; i < byOffset.length; i++) {
    const previous = byOffset[i - 1] as Located;
    if ((byOffset[i] as Located).headerOffset < previous.dataStart + previous.compressedSize) throw malformed();
  }

  const located = new Map(entries.map((e) => [e.name, e]));
  return {
    entries: entries.map(({ name, size }) => ({ name, size })),
    read(name) {
      const entry = located.get(name);
      if (!entry) throw new TypeError('no such entry');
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
    },
  };
}
