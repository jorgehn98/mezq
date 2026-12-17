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

export function buildZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : Buffer.from(entry.data);
    const method = entry.method === 'store' ? 0 : 8;
    const stored = entry.raw ? Buffer.from(entry.raw) : method === 8 ? deflateRawSync(data) : data;
    const name = Buffer.from(entry.name, 'utf8');
    const flags = (entry.encrypted ? 1 : 0) | 0x800;
    const common = [u16(20), u16(flags), u16(method), u16(0), u16(0x21), u32(crc32(data)), u32(stored.length), u32(entry.declaredSize ?? data.length), u16(name.length), u16(0)];
    const local = Buffer.concat([u32(0x04034b50), ...common, name, stored]);
    centrals.push(Buffer.concat([u32(0x02014b50), u16(20), ...common, u16(0), u16(0), u16(0), u32(0), u32(offset), name]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(directory.length), u32(offset), u16(0)]);
  return Buffer.concat([...locals, directory, end]);
}

/** The EICAR antimalware test file, assembled here so no file of the repository starts with it. */
export const EICAR = Buffer.from(['X5O!P%@AP[4\\PZX54(P^)7CC)7}', '$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''), 'latin1');
