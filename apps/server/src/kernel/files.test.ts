import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_NESTING, MAX_ZIP_TOTAL_BYTES, openZip, sniff, ZipError, type ZipLimits } from './files.ts';
import { buildZip, CENTRAL, headerAt, LOCAL, type ZipEntry as BuiltEntry } from './testing/zip.ts';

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
      buildZip([{ name: 'word/document.xml', data: xml }, { name: 'word/styles.xml', data: '<s/>', method: 'store' }, { name: 'docProps/app.xml', data: '<a/>', descriptor: true }]),
      limits,
    );
    expect(zip.entries).toEqual([
      { name: 'word/document.xml', size: 5000 },
      { name: 'word/styles.xml', size: 4 },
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

  it('keeps its limits within what clamd scans whole', () => {
    const conf = readFileSync(new URL('../../../../infra/clamav/clamd.conf', import.meta.url), 'utf8');
    const mib = (directive: string) => Number(new RegExp(`^${directive} (\\d+)M$`, 'm').exec(conf)?.[1]) * 1024 * 1024;
    expect(MAX_ZIP_ENTRY_BYTES).toBeLessThanOrEqual(mib('MaxFileSize'));
    expect(MAX_ZIP_TOTAL_BYTES).toBeLessThanOrEqual(mib('MaxScanSize'));
    expect(MAX_ZIP_ENTRIES).toBeLessThanOrEqual(Number(/^MaxFiles (\d+)$/m.exec(conf)?.[1]));
    expect(MAX_ZIP_NESTING).toBeLessThan(Number(/^MaxRecursion (\d+)$/m.exec(conf)?.[1]));
    for (const above of [{ maxEntryBytes: MAX_ZIP_ENTRY_BYTES + 1 }, { maxTotalBytes: MAX_ZIP_TOTAL_BYTES + 1 }, { maxEntries: MAX_ZIP_ENTRIES + 1 }]) {
      expect(() => openZip(two(), { ...limits, ...above })).toThrow(TypeError);
    }
  });

  // Synthetic OOXML: the parts Word writes, with the first bytes that identify each type.
  const FONT_KEY = 'B4EA6E4D-2C1F-4E2B-9C3A-0D5E6F7A8B9C';
  const TRUETYPE = Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.alloc(60, 0x11)]);
  /** Obfuscates a font as Word does: its first 32 bytes XOR the key's 16 bytes, in reverse order. */
  const obfuscate = (font: Buffer, guid: string) => {
    const key = Buffer.from(guid.replaceAll('-', ''), 'hex').reverse();
    const out = Buffer.from(font);
    for (let i = 0; i < 32; i++) out[i] = (out[i] as number) ^ (key[i % 16] as number);
    return out;
  };
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  const emf = Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.alloc(36), Buffer.from(' EMF'), Buffer.alloc(40)]);
  const ole2 = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504)]);
  const xlsx = () =>
    buildZip([
      { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types/>' },
      { name: 'xl/workbook.xml', data: '<workbook/>' },
      { name: 'xl/worksheets/sheet1.xml', data: '<worksheet/>' },
    ]);
  const docx = (...extra: BuiltEntry[]) =>
    buildZip([
      { name: '[Content_Types].xml', data: '\ufeff<?xml version="1.0"?><Types/>' },
      { name: 'word/document.xml', data: '<w:document/>' },
      { name: 'word/', data: '', method: 'store' },
      ...extra,
    ]);

  it('accepts a DOCX with a chart, whose workbook it verifies as a nested archive', () => {
    const open = () => openZip(
      docx(
        { name: 'word/charts/chart1.xml', data: '<c:chartSpace/>' },
        { name: 'word/embeddings/Microsoft_Excel_Worksheet.xlsx', data: xlsx(), method: 'store' },
        { name: 'word/media/image1.png', data: png },
        { name: 'word/media/image2.emf', data: emf },
        { name: 'word/fontTable.xml', data: `<w:fonts><w:font><w:embedRegular r:id="rId1" w:fontKey="{${FONT_KEY}}"/></w:font></w:fonts>` },
        { name: 'word/fonts/font1.odttf', data: obfuscate(TRUETYPE, FONT_KEY) },
      ),
      { ...limits, maxEntries: 12 }, // the workbook's 3 entries count with the document's 9
    );
    expect(codeOf(open)).toBe('ok');
    expect(open().entries.map((e) => e.name)).toContain('word/embeddings/Microsoft_Excel_Worksheet.xlsx');
  });

  it('inflates and checks every entry, also one declared empty', () => {
    const lying = docx({ name: 'word/empty.xml', data: '<a/>', raw: deflateRawSync(Buffer.from('<a>more than nothing</a>')), declaredSize: 0 });
    expect(codeOf(() => openZip(lying, { ...limits, maxEntries: 20 }))).toBe('zip_malformed');
  });

  it.each<[string, string, Buffer, string]>([
    ['a font obfuscated with the GUID of its name', `word/fonts/{${FONT_KEY}}.odttf`, obfuscate(TRUETYPE, FONT_KEY), 'ok'],
    ['an OpenType font obfuscated with the GUID of its name', `word/fonts/{${FONT_KEY}}.odttf`, obfuscate(Buffer.concat([Buffer.from('OTTO'), Buffer.alloc(60)]), FONT_KEY), 'ok'],
    ['arbitrary bytes named after a GUID', `word/fonts/{${FONT_KEY}}.odttf`, Buffer.alloc(64, 0x5a), 'zip_part_refused'],
    ['arbitrary bytes without any key', 'word/fonts/font1.odttf', Buffer.alloc(64, 0x5a), 'zip_part_refused'],
    ['a font obfuscated with another key', `word/fonts/{${FONT_KEY}}.odttf`, obfuscate(TRUETYPE, '00112233-4455-6677-8899-AABBCCDDEEFF'), 'zip_part_refused'],
  ])('accepts an .odttf part only when it deobfuscates to a font: %s', (_name, name, data, code) => {
    expect(codeOf(() => openZip(docx({ name, data }), limits))).toBe(code);
  });

  describe('the font table’s keys', () => {
    const table = (attributes: string) => ({ name: 'word/fontTable.xml', data: `<w:fonts><w:font><w:embedRegular ${attributes}/></w:font></w:fonts>` });
    const font = (data: Buffer) => ({ name: 'word/fonts/font1.odttf', data });
    const open = (...extra: BuiltEntry[]) => codeOf(() => openZip(docx(...extra), { ...limits, maxEntries: 20 }));

    it.each([
      ['single quotes', `w:fontKey='{${FONT_KEY}}'`],
      ['spaces around =', `w:fontKey = "{${FONT_KEY}}"`],
      ['another namespace prefix', `ns0:fontKey="{${FONT_KEY}}"`],
      ['no braces and lowercase', `w:fontKey="${FONT_KEY.toLowerCase()}"`],
    ])('reads a key written with %s', (_name, attributes) => {
      expect(open(table(attributes), font(obfuscate(TRUETYPE, FONT_KEY)))).toBe('ok');
    });

    it('ignores a key that is not a whole GUID', () => {
      // A short "key" of 4 bytes, the rest zero: a font that only such a key would reveal stays refused.
      const partial = Buffer.from(TRUETYPE);
      const short = Buffer.from('11223344', 'hex').reverse();
      for (let i = 0; i < 32; i++) partial[i] = (partial[i] as number) ^ (i % 16 < 4 ? (short[i % 16] as number) : 0);
      expect(open(table('w:fontKey="11223344"'), font(partial))).toBe('zip_part_refused');
    });

    it('counts a repeated key once, and refuses a table with more than 64 keys', () => {
      const repeated = Array.from({ length: 100 }, () => `w:fontKey="{${FONT_KEY}}"`).join(' ');
      expect(open(table(repeated), font(obfuscate(TRUETYPE, FONT_KEY)))).toBe('ok');
      const many = Array.from({ length: 65 }, (_, i) => `w:fontKey="{${i.toString(16).padStart(8, '0')}-0000-0000-0000-000000000000}"`).join(' ');
      expect(open(table(many), font(obfuscate(TRUETYPE, FONT_KEY)))).toBe('zip_too_large');
    });
  });

  it.each<[string, Buffer]>([
    ['binary bytes after the first <', Buffer.concat([Buffer.from('<a>'), Buffer.from([0x00, 0xff, 0xfe, 0x01])])],
    ['a control character', Buffer.from('<a>\u001b[31m</a>')],
    ['Latin-1 text', Buffer.from('<a>Desviaci\xf3n</a>', 'latin1')],
  ])('refuses an XML part holding %s', (_name, data) => {
    expect(codeOf(() => openZip(docx({ name: 'word/custom.xml', data }), limits))).toBe('zip_part_refused');
  });

  it('accepts a DOCX with an embedded OLE2 object, which clamd scans whole', () => {
    expect(codeOf(() => openZip(docx({ name: 'word/embeddings/oleObject1.bin', data: ole2 }), limits))).toBe('ok');
  });

  it.each<[string, Buffer]>([
    ['gzip', Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0])],
    ['bzip2', Buffer.from('BZh91AY&SY')],
    ['xz', Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])],
    ['7z', Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
    ['RAR', Buffer.from('Rar!\u001a\u0007\u0000')],
    ['CAB', Buffer.from('MSCF\u0000\u0000\u0000\u0000')],
    ['a ZIP with bytes before it', Buffer.concat([Buffer.from('MZ'), buildZip([{ name: 'a.xml', data: '<a/>' }])])],
    ['an unknown binary', Buffer.from([0x00, 0x13, 0x37, 0x42, 0x99])],
    ['plain text', Buffer.from('not markup')],
  ])('refuses a part that is %s', (_name, data) => {
    expect(codeOf(() => openZip(docx({ name: 'word/embeddings/object.bin', data }), limits))).toBe('zip_part_refused');
  });

  it('refuses archives nested deeper than MAX_ZIP_NESTING', () => {
    let nested = xlsx();
    for (let depth = 0; depth < MAX_ZIP_NESTING; depth++) nested = buildZip([{ name: `level${depth}.xlsx`, data: nested, method: 'store' }]);
    expect(codeOf(() => openZip(docx({ name: 'word/embeddings/deep.zip', data: nested, method: 'store' }), limits))).toBe('zip_nested');
  });

  it('spends one budget across every nested level', () => {
    // Each level fits on its own; together they pass maxTotalBytes.
    const big = '<x/>'.padEnd(700 * 1024, ' ');
    const inner = buildZip([{ name: 'xl/sheet1.xml', data: big }, { name: 'xl/sheet2.xml', data: big }]);
    const outer = docx({ name: 'word/document2.xml', data: big }, { name: 'word/embeddings/book.xlsx', data: inner });
    expect(codeOf(() => openZip(outer, limits))).toBe('zip_too_large');
  });

  it('applies every structural check to a nested archive', () => {
    const inner = xlsx();
    inner.writeUInt16LE(0, headerAt(inner, 0x04034b50) + LOCAL.method); // local method disagrees
    expect(codeOf(() => openZip(docx({ name: 'word/embeddings/book.xlsx', data: inner, method: 'store' }), limits))).toBe('zip_malformed');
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

describe('where openZip runs', () => {
  it('only inside isolated tasks, since it inflates synchronously', () => {
    // Lexical and cheap: production modules that import openZip must be isolatedTask modules.
    const root = fileURLToPath(new URL('../', import.meta.url));
    const callers = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && file !== join('kernel', 'files.ts'))
      .filter((file) => /import\s*\{[^}]*\bopenZip\b[^}]*\}\s*from/.test(readFileSync(join(root, file), 'utf8')));
    for (const file of callers) expect(readFileSync(join(root, file), 'utf8'), file).toMatch(/\bisolatedTask\(/);
  });
});
