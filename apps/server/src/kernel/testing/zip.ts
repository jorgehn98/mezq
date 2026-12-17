import { crc32, deflateRawSync } from 'node:zlib';

// Builds ZIP archives for tests, including the malformed and hostile ones real tools refuse to write.

export interface ZipEntry {
  name: string;
  data: Uint8Array | string;
  /** Default `deflate`. */
  method?: 'store' | 'deflate';
  /** Sets the encryption flag; the data stays as given. */
  encrypted?: boolean;
  /** The uncompressed size written in the headers, instead of the real one. */
  declaredSize?: number;
  /** Bytes to store instead of compressing `data` (the declared sizes still describe `data`). */
  raw?: Uint8Array;
  /** Writes sizes and CRC in a signed data descriptor after the data (flag bit 3), zeros in the local header. */
  descriptor?: boolean;
  /** Bytes after this entry, outside any entry. */
  after?: Uint8Array;
}

export interface ZipOptions {
  /** Bytes before the first entry. */
  prefix?: Uint8Array;
  comment?: Uint8Array;
}

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};

/** Field offsets inside a central directory header, to tamper with a built archive. */
export const CENTRAL = { flags: 8, method: 10, crc: 16, compressedSize: 20, size: 24, diskStart: 34, extraLength: 30 } as const;
/** Field offsets inside a local file header. */
export const LOCAL = { flags: 6, method: 8, crc: 14, compressedSize: 18, size: 22 } as const;

/** Offset of the `index`-th header with `signature` (0x02014b50 central, 0x04034b50 local). */
export function headerAt(zip: Buffer, signature: number, index = 0): number {
  let at = -1;
  for (let i = 0; i <= index; i++) {
    at = zip.indexOf(u32(signature), at + 1);
    if (at < 0) throw new Error('no such header');
  }
  return at;
}

export function buildZip(entries: ZipEntry[], options: ZipOptions = {}): Buffer {
  const parts: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  const push = (b: Buffer) => {
    parts.push(b);
    offset += b.length;
  };
  if (options.prefix) push(Buffer.from(options.prefix));
  for (const entry of entries) {
    const data = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : Buffer.from(entry.data);
    const method = entry.method === 'store' ? 0 : 8;
    const stored = entry.raw ? Buffer.from(entry.raw) : method === 8 ? deflateRawSync(data) : data;
    const name = Buffer.from(entry.name, 'utf8');
    const flags = (entry.encrypted ? 1 : 0) | (entry.descriptor ? 8 : 0) | 0x800;
    const sizes = [u32(crc32(data)), u32(stored.length), u32(entry.declaredSize ?? data.length)];
    const head = (local: boolean) => [u16(20), u16(flags), u16(method), u16(0), u16(0x21), ...(local && entry.descriptor ? [u32(0), u32(0), u32(0)] : sizes), u16(name.length), u16(0)];
    centrals.push(Buffer.concat([u32(0x02014b50), u16(20), ...head(false), u16(0), u16(0), u16(0), u32(0), u32(offset), name]));
    push(Buffer.concat([u32(0x04034b50), ...head(true), name, stored]));
    if (entry.descriptor) push(Buffer.concat([u32(0x08074b50), ...sizes]));
    if (entry.after) push(Buffer.from(entry.after));
  }
  const directory = Buffer.concat(centrals);
  const comment = Buffer.from(options.comment ?? []);
  const end = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(directory.length), u32(offset), u16(comment.length), comment]);
  return Buffer.concat([...parts, directory, end]);
}

/** The EICAR antimalware test file, assembled here so no file of the repository starts with it. */
export const EICAR = Buffer.from(['X5O!P%@AP[4\\PZX54(P^)7CC)7}', '$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''), 'latin1');
