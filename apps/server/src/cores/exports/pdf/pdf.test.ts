import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { breakLines, layOut, type Block, type Frame, type Style } from './layout.ts';
import { subsetTrueType } from './subset.ts';
import { flat, pdfStreams, pdfText } from './testing.ts';
import { SYMBOLS } from './symbols.ts';
import { FontUse, MAX_DISTINCT_MISSING } from './text.ts';
import { readTrueType } from './truetype.ts';
import { WORDMARK_PATHS } from './wordmark.ts';
import { A4, textString, writePdf } from './writer.ts';

const read = (name: string) => readFileSync(new URL(`fonts/${name}`, import.meta.url));
const SANS = readTrueType(read('IBMPlexSans-Regular.ttf'));
const SEMIBOLD = readTrueType(read('IBMPlexSans-SemiBold.ttf'));
const MONO = readTrueType(read('IBMPlexMono-Regular.ttf'));
const ICC = read('sRGB2014.icc');

const FRAME: Frame = { width: A4.width, height: A4.height, firstTop: 60, top: 60, bottom: A4.height - 60, left: 50, right: A4.width - 50, labelWidth: 140, gap: 12, ruleColor: [0.8, 0.8, 0.8] };
/** A frame whose pages hold `lines` lines of 10 pt text (14 pt each) and nothing more. */
const linesFrame = (lines: number): Frame => ({ ...FRAME, firstTop: 60, top: 60, bottom: 60 + lines * 14 + 1 });

/** A PDF of the blocks (a string is a paragraph), in Plex Sans at 10 pt. */
function draw(content: (string | ((style: Style) => Block))[], frame: Frame = FRAME) {
  const font = new FontUse(SANS, 'F1');
  const style: Style = { font, size: 10, color: [0, 0, 0] };
  const pages = layOut(
    content.map((c): Block => (typeof c === 'string' ? { kind: 'text', runs: [{ text: c, style }], before: 4 } : c(style))),
    frame,
    () => {},
  );
  const bytes = writePdf({
    pages: pages.map((p) => p.content),
    fonts: [font],
    forms: [],
    icc: ICC,
    id: '0123456789abcdef0123456789abcdef',
    title: 'test',
    language: 'en-GB',
    producer: 'test',
    createdAt: '2026-12-18T14:03:07.000Z',
    mezq: { aiContent: true, contentSha256: 'c'.repeat(64), recordSha256: 'r'.repeat(64), reportTemplateVersion: 'test' },
  });
  return { bytes, pages, font };
}
const contentOf = (bytes: Uint8Array) => pdfStreams(bytes).map((s) => s.data.toString('latin1')).join('\n');

/**
 * The glyph each CID the font drew is shown with, read back from the file's CIDToGIDMap stream (two
 * bytes per CID): PDF/A-2 forbids showing .notdef, GID 0.
 */
function glyphsShown(bytes: Uint8Array, font: FontUse): number[] {
  const cids = font.cids();
  const last = Math.max(...cids.map((c) => c.cid));
  // A stream with no keys of its own and exactly one entry per CID up to the last one drawn.
  const map = pdfStreams(bytes).find((s) => /^<< {2}\/Filter \/FlateDecode \/Length \d+ >>\n$/.test(s.dict) && s.data.length === 2 * (last + 1));
  if (!map) throw new Error('no CIDToGIDMap stream');
  return cids.map((c) => map.data.readUInt16BE(2 * c.cid));
}

/** The characters QA texts use most (stage E5, «Fuentes y Unicode»), and basic Greek. */
const QA_CHARACTERS = 'áéíóúüñÁÉÍÓÚÑ¿¡€≤≥µ±°×÷“”‘’«»–—…→';
const GREEK = 'αβγδεζηθικλμνξοπρςστυφχψωΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ';

describe('the PDF writer', () => {
  it('gives back the QA characters and Greek exactly, each with its glyph and no ActualText', async () => {
    const text = 'Temperatura ≤ 25 °C ± 2 °C; 5 µg → «válido» “sic” ‘x’ – — … ¿¡€×÷ áéíóúüñÁÉÍÓÚÑ';
    const { bytes, font } = draw([text, GREEK]);
    const { pages } = await pdfText(bytes);
    expect(pages.join('')).toContain(text);
    expect(pages.join('')).toContain(GREEK);
    expect([font.missing, font.formats, font.rightToLeft]).toEqual([0, 0, 0]);
  });

  it('draws characters without a glyph with the font’s visible U+FFFD glyph, never .notdef, extracts them exactly, counts them and keeps the string whole in ActualText', async () => {
    const text = 'Lote 漢-1 revisado 😀 por QA';
    const { bytes, font } = draw([text]);
    expect((await pdfText(bytes)).pages.join('')).toContain(text);
    expect([font.missing, font.substituted]).toEqual([2, 0]);
    const shown = glyphsShown(bytes, font);
    expect(shown).not.toContain(0);
    expect(shown.filter((gid) => gid === SANS.glyphOf(0xfffd))).toHaveLength(2);
    expect(contentOf(bytes)).toContain(`/Span << /ActualText ${textString(text)} >> BDC`);
  });

  it('draws the signs Plex lacks and QA texts have, and copied text gives each character back, with no notice to give', async () => {
    const text = 'SAL ≤ 10⁻⁶ y 5×10⁺³; cámara a −20 ℃ ⇒ alarma; ☑ conforme ☐ no conforme ☒ no aplica; ■ lote ▪ caja ✗ ✘ ✔ ⇐ ⇔ ⇑ ⇓ ⇨ ↵ ① ❷ ⑩';
    const { bytes, font } = draw([text]);
    expect(flat((await pdfText(bytes)).pages.join(''))).toBe(text);
    expect([font.missing, font.formats, font.rightToLeft]).toEqual([0, 0, 0]);
    expect(contentOf(bytes)).not.toContain('/ActualText');
  });

  it('draws each symbol with something to see, no wider than it says, and gives it its own code', async () => {
    const { bytes, font } = draw([SYMBOLS.join(' ')]);
    expect(font.missing).toBe(0);
    const shown = font.symbols.shown();
    // NFC writes U+2329 and U+232A as U+3008 and U+3009 before anything is drawn.
    expect(shown.map((s) => s.text).sort()).toEqual([...new Set(SYMBOLS.map((c) => c.normalize('NFC')))].sort());
    expect(new Set(shown.map((s) => s.code)).size).toBe(shown.length);
    for (const { text, glyph } of shown) {
      const xs = [...glyph.content.matchAll(/(-?[\d.]+) -?[\d.]+ (?=[mlc]|-?[\d.])/g)].map((m) => Number(m[1]));
      // The layout measures what the page draws: words never overlap.
      expect(font.width(text, 1000)).toBe(glyph.advance);
      expect([text, xs.length > 2, Math.min(...xs) >= -60 && Math.max(...xs) <= glyph.advance + 60]).toEqual([text, true, true]);
    }
    expect(contentOf(bytes).match(/ d1\n/g)).toHaveLength(shown.length);
    expect(flat((await pdfText(bytes)).pages.join(' ')).replace(/ /g, '')).toBe(SYMBOLS.join('').normalize('NFC'));
  });

  it('shows a symbol beside a character nobody draws, the string whole in ActualText', async () => {
    const text = 'Lote 漢 ☒ 10⁻⁶';
    const { bytes, font } = draw([text]);
    expect(font.missing).toBe(1);
    expect(flat((await pdfText(bytes)).pages.join(''))).toBe(text);
    expect(contentOf(bytes)).toContain(`/Span << /ActualText ${textString(text)} >> BDC`);
  });

  // What extraction does not keep (EXP-D2): pdf.js drops format characters (Cf), even those with a
  // glyph, and gives right-to-left text in its visual order. The original is whole in ActualText.
  it.each([
    ['a zero width joiner', 'A\u200DB', 'AB', [1, 0]],
    ['a soft hyphen', 'soft\u00ADhyphen', 'softhyphen', [1, 0]],
    ['a byte order mark', 'Texto\uFEFFcon marca', 'Texto con marca', [1, 0]],
    ['right-to-left text', 'Lote שלום עולם 5', '5 םלוע םולש Lote', [0, 8]],
  ])('keeps %s whole in ActualText, counts it, and extraction gives it as pdf.js reads it', async (_, text, extracted, counts) => {
    const { bytes, font } = draw([text]);
    expect([font.formats, font.rightToLeft]).toEqual(counts);
    expect((await pdfText(bytes)).pages.join('').trim()).toBe(extracted);
    expect(contentOf(bytes)).toContain(`/Span << /ActualText ${textString(text)} >> BDC`);
  });

  it(`gives its own CID to ${MAX_DISTINCT_MISSING} distinct characters without a glyph, and the next ones the U+FFFD substitute, with the original in ActualText`, async () => {
    const distinct = Array.from({ length: MAX_DISTINCT_MISSING }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
    const past = String.fromCodePoint(0x4e00 + MAX_DISTINCT_MISSING);
    const { bytes, font } = draw([distinct, `${past} ${distinct.slice(0, 1)} ${past}`]);
    expect([font.missing, font.substituted]).toEqual([MAX_DISTINCT_MISSING + 3, 2]);
    expect(glyphsShown(bytes, font)).not.toContain(0);
    const text = (await pdfText(bytes)).pages.join('');
    expect(flat(text).replace(/ /g, '')).toBe(`${distinct}\uFFFD${distinct.slice(0, 1)}\uFFFD`);
    expect(contentOf(bytes)).toContain(`/ActualText ${textString(`${past} ${distinct.slice(0, 1)} ${past}`)}`);
  });

  it('cannot be broken by text that looks like PDF syntax', async () => {
    const text = 'a) b\\ c% d BT ET (x) Tj <0041> endstream %%EOF';
    const { bytes } = draw([text]);
    const { pages } = await pdfText(bytes);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain(text);
  });

  it('breaks lines at spaces and a token wider than the column between characters', async () => {
    const style: Style = { font: new FontUse(SANS, 'F1'), size: 10, color: [0, 0, 0] };
    const hash = 'f'.repeat(120);
    const lines = breakLines([{ text: `uno dos ${hash} tres\n\ncuatro`, style }], 200);
    const texts = lines.map((l) => l.words.map((w) => w.text).join(' '));
    // The hash fills whole lines, then «tres» goes where it fits; the empty line stays.
    expect(texts[0]).toBe('uno dos');
    expect(texts.slice(1, -2).join('')).toBe(`${hash}tres`);
    expect(texts.slice(1, -3).every((t) => /^f+$/.test(t))).toBe(true);
    expect(texts.slice(-2)).toEqual(['', 'cuatro']);
    expect(lines.every((l) => l.words.reduce((x, w) => x + w.space + w.width, 0) <= 200)).toBe(true);
    const words = Array.from({ length: 400 }, (_, i) => `palabra${i}`).join(' ');
    const { pages } = await pdfText(draw([words]).bytes);
    expect(flat(pages.join(' '))).toBe(words);
  });

  it('measures each character of a long token once (a run of combining marks)', { timeout: 2000 }, () => {
    const style: Style = { font: new FontUse(SANS, 'F1'), size: 10, color: [0, 0, 0] };
    const token = `${'a'.repeat(100)}${'\u0332'.repeat(100_000)}`;
    const lines = breakLines([{ text: token, style }], 200);
    expect(lines.map((l) => l.words.map((w) => w.text).join('')).join('')).toBe(token);
  });

  it('keeps the first two lines of a paragraph together at the foot of a page', async () => {
    // Room for five lines: four one-line paragraphs leave one, and a three-line paragraph does not start there.
    const { bytes } = draw(['a', 'b', 'c', 'd', 'e\nf\ng'], { ...linesFrame(5), bottom: 60 + 4 * 18 + 14 + 1 });
    expect((await pdfText(bytes)).pages.map(flat)).toEqual(['a b c d', 'e f g']);
  });

  it('never leaves the last line of a paragraph alone at the head of a page', async () => {
    const { bytes } = draw(['a\nb\nc\nd'], linesFrame(3));
    expect((await pdfText(bytes)).pages.map(flat)).toEqual(['a b', 'c d']);
  });

  /** A quote, its anchor and its attribution kept whole with what follows, then its note: as render.ts draws a citation. */
  const quoted: ((style: Style) => Block)[] = [
    (style) => ({ kind: 'text', runs: [{ text: 'q1\nq2\nq3', style }], before: 4, quote: true, keep: true, whole: true }),
    (style) => ({ kind: 'text', runs: [{ text: 'ancla', style }], before: 4, keep: true, whole: true }),
    (style) => ({ kind: 'text', runs: [{ text: 'atribución', style }], before: 4, keep: true, whole: true }),
    (style) => ({ kind: 'text', runs: [{ text: 'nota', style }], before: 4 }),
  ];

  it('moves a quote with its anchor, attribution and note whole to the next page when it fits on one', async () => {
    // Eight lines a page: three one-line paragraphs, then six lines that must stay together.
    const { bytes } = draw(['a', 'b', 'c', ...quoted], { ...linesFrame(8), bottom: 60 + 8 * 18 + 1 });
    expect((await pdfText(bytes)).pages.map(flat)).toEqual(['a b c', 'q1 q2 q3 ancla atribución nota']);
  });

  it('moves such a group whole when it fits on an empty page exactly, the space before it dropped there', async () => {
    // The group is 96 pt without its 4 pt before (a 42 pt quote, three 18 pt notes): exactly the page's body.
    const { bytes } = draw(['a', ...quoted], { ...FRAME, firstTop: 60, top: 60, bottom: 60 + 3 * 14 + 3 * 18 });
    expect((await pdfText(bytes)).pages.map(flat)).toEqual(['a', 'q1 q2 q3 ancla atribución nota']);
  });

  it('splits such a group only when it does not fit on an empty page, keeping together the most of its end that does', async () => {
    const { bytes } = draw(['a', ...quoted], { ...linesFrame(4), bottom: 60 + 4 * 18 + 1 });
    expect((await pdfText(bytes)).pages.map(flat)).toEqual(['a q1 q2', 'q3 ancla atribución nota']);
  });

  it('gives the same bytes for the same input', () => {
    const text = 'Desviación 2026-14 · µg ≤ 5';
    expect(Buffer.from(draw([text]).bytes).equals(Buffer.from(draw([text]).bytes))).toBe(true);
  });
});

describe('the wordmark', () => {
  it('is the paths, fills and offsets of mezq-wordmark-dark.svg', () => {
    const svg = readFileSync(new URL('../../../../../web/public/brand/mezq-wordmark-dark.svg', import.meta.url), 'utf8');
    const paths = [...svg.matchAll(/<g fill="(#[0-9a-f]{6})">([\s\S]*?)<\/g>/g)].flatMap(([, fill, group]) =>
      [...(group as string).matchAll(/<path d="([^"]+)" transform="translate\((\d+) 0\)"\/>/g)].map(([, d, dx]) => ({ fill, dx: Number(dx), d })),
    );
    expect(svg).toContain('viewBox="0 0 2630 732"');
    expect(svg).toContain('translate(0 532) scale(1 -1)');
    expect(WORDMARK_PATHS).toEqual(paths);
  });
});

describe('the font subset', () => {
  /** Each glyph's length in a TrueType file's glyf table, read from its long loca. */
  const glyphLengths = (file: Uint8Array) => {
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const tables = new Map<string, number>();
    for (let i = 0; i < view.getUint16(4); i++) tables.set(String.fromCharCode(...file.subarray(12 + 16 * i, 16 + 16 * i)), view.getUint32(20 + 16 * i));
    const loca = tables.get('loca') as number;
    return Array.from({ length: SANS.numGlyphs }, (_, gid) => view.getUint32(loca + 4 * (gid + 1)) - view.getUint32(loca + 4 * gid));
  };

  it('keeps the used glyphs, the components of a composite one and .notdef, and empties the rest', () => {
    const composite = SANS.glyphOf('é'.codePointAt(0) as number);
    const components = SANS.components(composite);
    expect(components.length).toBeGreaterThan(0);
    const lengths = glyphLengths(subsetTrueType(SANS, [composite]));
    for (const gid of [0, composite, ...components]) expect(lengths[gid]).toBeGreaterThan(0);
    expect(lengths.filter((n) => n > 0)).toHaveLength(new Set([0, composite, ...components]).size);
  });

  it('is a valid sfnt: its whole-file checksum is the one TrueType fixes', () => {
    const file = subsetTrueType(SANS, [SANS.glyphOf(65), SANS.glyphOf(0xe9)]);
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    let sum = 0;
    for (let at = 0; at < file.length; at += 4) sum = (sum + view.getUint32(at)) >>> 0;
    expect(sum).toBe(0xb1b0afba);
  });
});

describe('IBM Plex coverage', () => {
  // The result goes to exports.md (EXP-D2): Plex Sans and SemiBold hold every QA character and
  // basic Greek; Plex Mono, which prints only identifiers, versions and hashes, has no Greek but π.
  it.each([
    ['Sans Regular', SANS, ''],
    ['Sans SemiBold', SEMIBOLD, ''],
    ['Mono Regular', MONO, 'αβγδεζηθικλμνξορςστυφχψωΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ'],
  ])('lists the QA characters Plex %s has no glyph for', (_, font, missing) => {
    expect([...(QA_CHARACTERS + GREEK)].filter((c) => font.glyphOf(c.codePointAt(0) as number) === 0).join('')).toBe(missing);
  });
});
