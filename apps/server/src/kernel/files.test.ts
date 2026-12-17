import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { MAX_ZIP_ENTRY_BYTES, openZip, sniff, ZipError, type ZipLimits } from './files.ts';
import { buildZip, CENTRAL, headerAt, LOCAL } from './testing/zip.ts';

const limits: ZipLimits = { maxEntries: 10, maxEntryBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024 };
const codeOf = (run: () => unknown) => {
  try {
    run();
    return 'ok';
  } catch (error) {
    return error instanceof ZipError ? error.code : error;
  }
};

describe('sniff', () => {
  it.each([
    ['a PDF', Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj'), 'pdf'],
    ['a ZIP (DOCX)', buildZip([{ name: '[Content_Types].xml', data: '<Types/>' }]), 'zip'],
    ['UTF-8 text', Buffer.from('Desviación nº 41\r\n\tCAPA propuesta\f'), 'text'],
    ['UTF-8 text with a BOM', Buffer.from('\ufeffInforme'), 'text'],
    ['text cut inside a character at the end of the head', Buffer.concat([Buffer.alloc(4095, 'a'), Buffer.from('ñ')]), 'text'],
  ])('recognizes %s', (_name, bytes, format) => {
    expect(sniff(bytes)).toBe(format);
  });

  it.each([
    ['an OLE2 file (legacy Word, encrypted Office)', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])],
    ['an empty ZIP (end record only)', Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0])],
    ['text with a NUL', Buffer.from('abc\u0000def')],
    ['text with an escape sequence', Buffer.from('abc\u001b[31m')],
    ['Latin-1 text', Buffer.from('Desviaci\xf3n', 'latin1')],
    ['UTF-16 text', Buffer.from('\ufeffInforme', 'utf16le')],
    ['nothing', Buffer.alloc(0)],
    ['a PDF header after other bytes', Buffer.from('\u0000%PDF-1.7')],
  ])('refuses %s', (_name, bytes) => {
    expect(sniff(bytes)).toBeNull();
  });
});

describe('openZip', () => {
  const entry = (name = 'word/document.xml', data = '<w:document/>'.padEnd(300, ' ')) => ({ name, data });
  const two = () => buildZip([entry('a.xml'), entry('b.xml')]);
  /** Rewrites a 16- or 32-bit field of the archive. */
  const patch = (zip: Buffer, at: number, value: number, bytes: 2 | 4 = 4) => {
    if (bytes === 2) zip.writeUInt16LE(value, at);
    else zip.writeUInt32LE(value, at);
    return zip;
  };
  const centralAt = (zip: Buffer, i = 0) => headerAt(zip, 0x02014b50, i);
  const localAt = (zip: Buffer, i = 0) => headerAt(zip, 0x04034b50, i);

  it('lists and reads stored and deflated entries, with or without a data descriptor', () => {
    const xml = '<w:document>'.padEnd(5000, 'x');
    const zip = openZip(
      buildZip([{ name: 'word/document.xml', data: xml }, { name: 'mimetype', data: 'text', method: 'store' }, { name: 'docProps/app.xml', data: '<a/>', descriptor: true }]),
      limits,
    );
    expect(zip.entries).toEqual([
      { name: 'word/document.xml', size: 5000 },
      { name: 'mimetype', size: 4 },
      { name: 'docProps/app.xml', size: 4 },
    ]);
    expect(zip.read('word/document.xml').toString()).toBe(xml);
    expect(zip.read('docProps/app.xml').toString()).toBe('<a/>');
  });

  it('refuses at opening an entry that inflates past its declared size, without inflating the rest', () => {
    // 200 MiB of zeros declared as 1 KiB: inflation stops one byte past it.
    const bomb = buildZip([{ name: 'word/document.xml', data: Buffer.alloc(1024), raw: deflateRawSync(Buffer.alloc(200 * 1024 * 1024)) }]);
    const before = process.memoryUsage().arrayBuffers;
    expect(codeOf(() => openZip(bomb, limits))).toBe('zip_malformed');
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(16 * 1024 * 1024);
  });

  it('refuses entries declared past the limits before inflating any', () => {
    expect(codeOf(() => openZip(buildZip([{ name: 'big.xml', data: 'x', declaredSize: limits.maxEntryBytes + 1 }]), limits))).toBe('zip_too_large');
    const three = [1, 2, 3].map((i) => ({ name: `part${i}.xml`, data: 'x', declaredSize: limits.maxEntryBytes }));
    expect(codeOf(() => openZip(buildZip(three), limits))).toBe('zip_too_large');
    const many = Array.from({ length: limits.maxEntries + 1 }, (_, i) => ({ name: `f${i}`, data: 'x' }));
    expect(codeOf(() => openZip(buildZip(many), limits))).toBe('zip_too_large');
  });

  it('keeps its entry limit within what clamd scans whole (MaxFileSize)', () => {
    const conf = readFileSync(new URL('../../../../infra/clamav/clamd.conf', import.meta.url), 'utf8');
    const maxFileSize = Number(/^MaxFileSize (\d+)M$/m.exec(conf)?.[1]) * 1024 * 1024;
    expect(MAX_ZIP_ENTRY_BYTES).toBeLessThanOrEqual(maxFileSize);
    expect(() => openZip(two(), { ...limits, maxEntryBytes: MAX_ZIP_ENTRY_BYTES + 1 })).toThrow(TypeError);
  });

  it.each([
    ['a ZIP', buildZip([{ name: 'inner.txt', data: 'x' }])],
    ['an OLE2 file', Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504)])],
  ])('refuses an entry that is itself %s', (_name, inner) => {
    expect(codeOf(() => openZip(buildZip([entry(), { name: 'word/embeddings/object.bin', data: inner }]), limits))).toBe('zip_nested');
  });

  // Each part of an entry must say the same in the central directory and in the local header (or
  // the data descriptor): parsers that read one or the other would see different archives.
  it.each<[string, (zip: Buffer) => Buffer, string]>([
    ['a different method in the local header', (z) => patch(z, localAt(z) + LOCAL.method, 0, 2), 'zip_malformed'],
    ['the encryption flag in the local header only', (z) => patch(z, localAt(z) + LOCAL.flags, 0x801, 2), 'zip_encrypted'],
    ['a different CRC in the local header', (z) => patch(z, localAt(z) + LOCAL.crc, 1), 'zip_malformed'],
    ['a different size in the local header', (z) => patch(z, localAt(z) + LOCAL.size, 1), 'zip_malformed'],
    ['a different compressed size in the local header', (z) => patch(z, localAt(z) + LOCAL.compressedSize, 1), 'zip_malformed'],
    ['a different name in the local header', (z) => (z.write('W', z.indexOf('word/document.xml')), z), 'zip_malformed'],
    ['an entry starting on another disk', (z) => patch(z, centralAt(z) + CENTRAL.diskStart, 1, 2), 'zip_unsupported'],
  ])('refuses %s', (_name, tamper, code) => {
    expect(codeOf(() => openZip(tamper(buildZip([entry()])), limits))).toBe(code);
  });

  it('refuses a data descriptor that disagrees with the central directory', () => {
    const zip = buildZip([{ ...entry(), descriptor: true }]);
    const descriptor = zip.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]));
    expect(codeOf(() => openZip(patch(Buffer.from(zip), descriptor + 4, 1), limits))).toBe('zip_malformed');
    expect(codeOf(() => openZip(patch(Buffer.from(zip), descriptor + 12, 1), limits))).toBe('zip_malformed');
  });

  it('refuses a stored entry with a data descriptor, whose end only the directory knows', () => {
    expect(codeOf(() => openZip(buildZip([{ ...entry(), method: 'store', descriptor: true }]), limits))).toBe('zip_malformed');
  });

  it.each<[string, Buffer]>([
    ['bytes before the first entry', buildZip([entry()], { prefix: Buffer.from('MZ prepended') })],
    ['bytes between two entries', buildZip([{ ...entry('a.xml'), after: Buffer.from('gap') }, entry('b.xml')])],
    ['bytes between the last entry and the directory', buildZip([{ ...entry(), after: Buffer.from('gap') }])],
    ['a second end record in the comment', buildZip([entry()], { comment: Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]) })],
  ])('refuses %s', (_name, zip) => {
    expect(codeOf(() => openZip(zip, limits))).toBe('zip_malformed');
  });

  it('refuses a directory larger than its entries', () => {
    const zip = two();
    const end = zip.length - 22;
    // One entry fewer than the directory holds: the second header is left over.
    patch(zip, end + 8, 1, 2);
    patch(zip, end + 10, 1, 2);
    expect(codeOf(() => openZip(zip, limits))).toBe('zip_malformed');
  });

  it('refuses entries whose data overlap, the trick of non-recursive ZIP bombs', () => {
    const zip = buildZip([{ name: 'a', data: 'first', method: 'store' }, { name: 'b', data: 'second', method: 'store' }]);
    // Stretch the first central entry over the second entry's local header.
    patch(zip, centralAt(zip) + CENTRAL.compressedSize, 40);
    patch(zip, centralAt(zip) + CENTRAL.size, 40);
    expect(codeOf(() => openZip(zip, limits))).toBe('zip_malformed');
  });

  it.each([
    ['exactly', 'a.xml', 'a.xml'],
    ['apart from case', 'Word/Document.xml', 'word/document.xml'],
  ])('refuses names repeated %s, which parsers resolve differently', (_name, first, second) => {
    expect(codeOf(() => openZip(buildZip([entry(first), entry(second)]), limits))).toBe('zip_malformed');
  });

  it('refuses an entry whose checksum does not match', () => {
    const zip = buildZip([{ name: 'a.txt', data: 'hola', method: 'store' }]);
    zip.write('X', zip.indexOf('hola'));
    expect(codeOf(() => openZip(zip, limits))).toBe('zip_malformed');
  });

  it.each([
    ['encrypted', buildZip([{ name: 'a', data: 'x', encrypted: true }]), 'zip_encrypted'],
    ['truncated', buildZip([{ name: 'a', data: 'x' }]).subarray(0, 40), 'zip_malformed'],
    ['not a ZIP', Buffer.from('%PDF-1.7 nothing else here at all, padded to be long enough'), 'zip_malformed'],
  ])('refuses an archive that is %s', (_name, bytes, code) => {
    expect(codeOf(() => openZip(bytes, limits))).toBe(code);
  });

  it('refuses ZIP64 in any of its forms, and compression methods other than stored and deflate', () => {
    const marker = buildZip([entry()]);
    marker.writeUInt32LE(0xffffffff, marker.length - 6);
    expect(codeOf(() => openZip(marker, limits))).toBe('zip_unsupported');
    // A ZIP64 extended-information field (id 1) in the central header.
    const extra = Buffer.from([1, 0, 0, 0]);
    const base = buildZip([entry()]);
    const central = centralAt(base);
    const nameEnd = central + 46 + 'word/document.xml'.length;
    const withExtra = Buffer.concat([base.subarray(0, nameEnd), extra, base.subarray(nameEnd)]);
    patch(withExtra, central + CENTRAL.extraLength, extra.length, 2);
    patch(withExtra, withExtra.length - 22 + 12, withExtra.readUInt32LE(withExtra.length - 22 + 12) + extra.length);
    expect(codeOf(() => openZip(withExtra, limits))).toBe('zip_unsupported');
    const bzip2 = buildZip([entry()]);
    patch(bzip2, centralAt(bzip2) + CENTRAL.method, 12, 2);
    patch(bzip2, localAt(bzip2) + LOCAL.method, 12, 2);
    expect(codeOf(() => openZip(bzip2, limits))).toBe('zip_unsupported');
  });
});
