import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { openZip, sniff, ZipError, type ZipLimits } from './files.ts';
import { buildZip } from './testing/zip.ts';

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
  it('lists and reads stored and deflated entries', () => {
    const xml = '<w:document>'.padEnd(5000, 'x');
    const zip = openZip(buildZip([{ name: 'word/document.xml', data: xml }, { name: 'mimetype', data: 'text', method: 'store' }]), limits);
    expect(zip.entries).toEqual([
      { name: 'word/document.xml', size: 5000 },
      { name: 'mimetype', size: 4 },
    ]);
    expect(zip.read('word/document.xml').toString()).toBe(xml);
    expect(zip.read('mimetype').toString()).toBe('text');
  });

  it('refuses an entry that inflates past its declared size, without inflating the rest', () => {
    // 200 MiB of zeros declared as 1 KiB: reading stops one byte past it.
    const bomb = buildZip([{ name: 'word/document.xml', data: Buffer.alloc(1024), raw: deflateRawSync(Buffer.alloc(200 * 1024 * 1024)) }]);
    const zip = openZip(bomb, limits);
    const before = process.memoryUsage().arrayBuffers;
    expect(codeOf(() => zip.read('word/document.xml'))).toBe('zip_malformed');
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(16 * 1024 * 1024);
  });

  it('refuses entries declared past the limits before reading any', () => {
    expect(codeOf(() => openZip(buildZip([{ name: 'big.xml', data: 'x', declaredSize: limits.maxEntryBytes + 1 }]), limits))).toBe('zip_too_large');
    const three = [1, 2, 3].map((i) => ({ name: `part${i}.xml`, data: 'x', declaredSize: limits.maxEntryBytes }));
    expect(codeOf(() => openZip(buildZip(three), limits))).toBe('zip_too_large');
    const many = Array.from({ length: limits.maxEntries + 1 }, (_, i) => ({ name: `f${i}`, data: 'x' }));
    expect(codeOf(() => openZip(buildZip(many), limits))).toBe('zip_too_large');
  });

  it('refuses entries whose data overlap, the trick of non-recursive ZIP bombs', () => {
    const zip = buildZip([{ name: 'a', data: 'first', method: 'store' }, { name: 'b', data: 'second', method: 'store' }]);
    // Stretch the first central entry over the second entry's local header.
    const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(40, central + 20);
    zip.writeUInt32LE(40, central + 24);
    expect(codeOf(() => openZip(zip, limits))).toBe('zip_malformed');
  });

  it('refuses an archive whose central and local names differ', () => {
    const zip = buildZip([{ name: 'word/document.xml', data: 'x' }]);
    zip.write('W', zip.indexOf('word/document.xml'));
    expect(codeOf(() => openZip(zip, limits))).toBe('zip_malformed');
  });

  it('refuses repeated names, which parsers resolve differently', () => {
    expect(codeOf(() => openZip(buildZip([{ name: 'a.xml', data: '1' }, { name: 'a.xml', data: '2' }]), limits))).toBe('zip_malformed');
  });

  it('refuses an entry whose checksum does not match', () => {
    const zip = buildZip([{ name: 'a.txt', data: 'hola', method: 'store' }]);
    zip.write('X', zip.indexOf('hola'));
    const archive = openZip(zip, limits);
    expect(codeOf(() => archive.read('a.txt'))).toBe('zip_malformed');
  });

  it.each([
    ['encrypted', buildZip([{ name: 'a', data: 'x', encrypted: true }]), 'zip_encrypted'],
    ['truncated', buildZip([{ name: 'a', data: 'x' }]).subarray(0, 40), 'zip_malformed'],
    ['not a ZIP', Buffer.from('%PDF-1.7 nothing else here at all, padded to be long enough'), 'zip_malformed'],
  ])('refuses an archive that is %s', (_name, bytes, code) => {
    expect(codeOf(() => openZip(bytes, limits))).toBe(code);
  });

  it('refuses ZIP64 and compression methods other than stored and deflate', () => {
    const zip64 = buildZip([{ name: 'a', data: 'x' }]);
    zip64.writeUInt32LE(0xffffffff, zip64.length - 6);
    expect(codeOf(() => openZip(zip64, limits))).toBe('zip_unsupported');
    const bzip2 = buildZip([{ name: 'a', data: 'x' }]);
    const central = bzip2.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bzip2.writeUInt16LE(12, central + 10);
    expect(codeOf(() => openZip(bzip2, limits))).toBe('zip_unsupported');
  });
});
