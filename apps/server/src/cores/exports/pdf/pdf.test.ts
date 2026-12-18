import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { breakLines, layOut, type Block, type Frame, type Style } from './layout.ts';
import { subsetTrueType } from './subset.ts';
import { compact, pdfStreams, pdfText } from './testing.ts';
import { FontUse } from './text.ts';
import { readTrueType } from './truetype.ts';
import { A4, writePdf } from './writer.ts';

const read = (name: string) => readFileSync(new URL(`fonts/${name}`, import.meta.url));
const SANS = readTrueType(read('IBMPlexSans-Regular.ttf'));
const SEMIBOLD = readTrueType(read('IBMPlexSans-SemiBold.ttf'));
const MONO = readTrueType(read('IBMPlexMono-Regular.ttf'));
const ICC = read('sRGB2014.icc');

const FRAME: Frame = { width: A4.width, height: A4.height, top: 60, bottom: A4.height - 60, left: 50, right: A4.width - 50, labelWidth: 140, gap: 12, ruleColor: [0.8, 0.8, 0.8] };

/** A PDF of one paragraph per text, in Plex Sans at 10 pt. */
function draw(texts: string[], frame: Frame = FRAME) {
  const font = new FontUse(SANS, 'F1');
  const style: Style = { font, size: 10, color: [0, 0, 0] };
  const pages = layOut(
    texts.map((text): Block => ({ kind: 'text', runs: [{ text, style }], before: 4 })),
    frame,
    () => {},
  );
  const bytes = writePdf({
    pages: pages.map((p) => p.content),
    fonts: [font],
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

/** The characters QA texts use most (stage E5, «Fuentes y Unicode»), and basic Greek. */
const QA_CHARACTERS = 'áéíóúüñÁÉÍÓÚÑ¿¡€≤≥µ±°×÷“”‘’«»–—…→';
const GREEK = 'αβγδεζηθικλμνξοπρςστυφχψωΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ';

describe('the PDF writer', () => {
  it('gives back the QA characters and Greek exactly, each with its glyph', async () => {
    const text = 'Temperatura ≤ 25 °C ± 2 °C; 5 µg → «válido» “sic” ‘x’ – — … ¿¡€×÷ áéíóúüñÁÉÍÓÚÑ';
    const { bytes, font } = draw([text, GREEK]);
    const { pages } = await pdfText(bytes);
    expect(pages.join('')).toContain(text);
    expect(pages.join('')).toContain(GREEK);
    expect(font.missing).toBe(0);
  });

  it('draws a character without a glyph as .notdef inside an ActualText span, extracts it exactly and counts it', async () => {
    const text = 'Lote 漢-1 revisado 😀 por QA';
    const { bytes, font } = draw([text]);
    expect((await pdfText(bytes)).pages.join('')).toContain(text);
    expect(font.missing).toBe(2);
    const content = pdfStreams(bytes).map((s) => s.data.toString('latin1')).join('\n');
    expect(content).toContain('/Span << /ActualText <FEFF6F22> >> BDC');
    expect(content).toContain('/Span << /ActualText <FEFFD83DDE00> >> BDC');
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
    expect(lines.length).toBeGreaterThan(4);
    expect(lines.every((l) => l.words.reduce((x, w) => x + w.space + w.width, 0) <= 200)).toBe(true);
    const words = Array.from({ length: 400 }, (_, i) => `palabra${i}`).join(' ');
    const text = (await pdfText(draw([words, hash]).bytes)).pages.join('\n');
    expect(compact(text)).toContain(compact(words) + hash);
  });

  it('keeps the first two lines of a paragraph together at the foot of a page', () => {
    // Room for five lines of 14 pt: four one-line paragraphs leave one, and a three-line paragraph does not start there.
    const frame = { ...FRAME, top: 0, bottom: 5 * 14 + 1 };
    const { pages } = draw(['a', 'b', 'c', 'd', 'e\nf\ng'], frame);
    expect(pages.map((p) => p.content.match(/BT /g)?.length)).toEqual([4, 3]);
  });

  it('never leaves the last line of a paragraph alone at the head of a page', () => {
    const frame = { ...FRAME, top: 0, bottom: 3 * 14 + 1 };
    const { pages } = draw(['a\nb\nc\nd'], frame);
    expect(pages.map((p) => p.content.match(/BT /g)?.length)).toEqual([2, 2]);
  });

  it('gives the same bytes for the same input', () => {
    const text = 'Desviación 2026-14 · µg ≤ 5';
    expect(Buffer.from(draw([text]).bytes).equals(Buffer.from(draw([text]).bytes))).toBe(true);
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
