/**
 * Characters of symbol fonts as the Unicode characters a reader sees (KNW-D2). These fonts draw their
 * own signs at the codes of ordinary letters: Word stores them at U+F000 plus the code, or as the
 * letter itself with the font as its only sign («m» in Symbol is μ, so «mg» is not milligrams).
 */

/** What stands for a character that is on the page and cannot be read. */
export const UNREADABLE = '\ufffd';

/** The whole Symbol font, from 0x21 and from 0xA0 (Adobe's Symbol encoding). */
const SYMBOL = new Map<number, string>([
  ...[...'!∀#∃%&∋()∗+,−./0123456789:;<=>?≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_‾αβχδεφγηιϕκλμνοπθρστυϖωξψζ{|}∼'].map((c, i): [number, string] => [0x21 + i, c]),
  ...[...'€ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓°±″≥×∝∂•÷≠≡≈…⏐⎯↵ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓◊〈®©™∑⎛⎜⎝⎡⎢⎣⎧⎨⎩⎪'].map((c, i): [number, string] => [0xa0 + i, c]),
  ...[...'〉∫⌠⎮⌡⎞⎟⎠⎤⎥⎦⎫⎬⎭'].map((c, i): [number, string] => [0xf1 + i, c]),
]);

/** What documents use of the Wingdings fonts: boxes, ticks, bullets, circled numbers and arrows. */
const WINGDINGS = new Map<number, string>([
  [0x6c, '●'], [0x6e, '■'], [0x6f, '☐'], [0x71, '❑'], [0x72, '❒'], [0x75, '◆'], [0x76, '❖'], [0x78, '☒'],
  ...[...'⓪①②③④⑤⑥⑦⑧⑨⑩⓿❶❷❸❹❺❻❼❽❾❿'].map((c, i): [number, string] => [0x80 + i, c]),
  [0x9e, '·'], [0x9f, '•'], [0xa7, '▪'], [0xa8, '☐'], [0xd8, '➢'],
  [0xdf, '←'], [0xe0, '→'], [0xe1, '↑'], [0xe2, '↓'], [0xe3, '↖'], [0xe4, '↗'], [0xe5, '↙'], [0xe6, '↘'],
  [0xe7, '←'], [0xe8, '→'], [0xe9, '↑'], [0xea, '↓'], [0xef, '⇦'], [0xf0, '⇨'], [0xf1, '⇧'], [0xf2, '⇩'],
  [0xfb, '✗'], [0xfc, '✓'], [0xfd, '☒'], [0xfe, '☑'],
]);
const WINGDINGS_2 = new Map<number, string>([[0x4f, '✗'], [0x50, '✓'], [0x51, '☒'], [0x52, '☑'], [0x53, '☒'], [0x54, '☒'], [0xa3, '☐']]);
const WEBDINGS = new Map<number, string>([[0x61, '✓'], [0x63, '☐'], [0x72, '✗']]);
const UNMAPPED = new Map<number, string>();

const FONTS = new Map<string, ReadonlyMap<number, string>>([
  ['symbol', SYMBOL], ['symbolmt', SYMBOL],
  ['wingdings', WINGDINGS], ['wingdings2', WINGDINGS_2], ['webdings', WEBDINGS],
  ['wingdings3', UNMAPPED], ['zapfdingbats', UNMAPPED], ['monotypesorts', UNMAPPED], ['marlett', UNMAPPED], ['mtextra', UNMAPPED],
]);
const fontTable = (font: string | undefined) => (font === undefined ? undefined : FONTS.get(font.toLowerCase().replace(/[\s-]/g, '')));

/**
 * Codes read without knowing the font, as in a PDF: those whose sign in the other symbol fonts is an
 * ornament nobody writes in a document. The rest stay unreadable: 0xA3 is ≤ in Symbol and an empty
 * box in Wingdings 2, 0x6D is μ in Symbol and a bullet in Wingdings.
 */
const ANY_FONT = new Map<number, string>([
  [0xb0, '°'], [0xb1, '±'], [0xb3, '≥'], [0xb4, '×'], [0xb7, '•'],
  [0xa7, '▪'], [0xa8, '☐'], [0xd8, '➢'], [0xdf, '←'], [0xe0, '→'], [0xfb, '✗'], [0xfc, '✓'], [0xfd, '☒'], [0xfe, '☑'],
]);

/**
 * `text` with the characters its font draws as signs replaced by them, and by U+FFFD the ones not
 * known. `ascii` is the font of its ASCII characters and `other` that of the rest, as `w:rFonts`
 * tells them apart. A character that is already Unicode (≤, ☒) stays.
 */
export function symbolText(text: string, ascii?: string, other: string | undefined = ascii): string {
  const table = fontTable(ascii);
  return text.replace(table ? /[!-~\uf000-\uf0ff]/g : /[\uf000-\uf0ff]/g, (c) => {
    const code = c.charCodeAt(0);
    if (code < 0x80) return table?.get(code) ?? UNREADABLE;
    if (code === 0xf020) return ' ';
    return (fontTable(other) ?? ANY_FONT).get(code - 0xf000) ?? UNREADABLE;
  });
}

/** The character of a `w:sym`: its hexadecimal code in its font, with or without the U+F000 offset. */
export function symbolOf(font: string | undefined, char: string | undefined): string {
  if (char === undefined || !/^[0-9a-f]{1,4}$/i.test(char)) return UNREADABLE;
  const code = parseInt(char, 16);
  if (code < 0x20) return UNREADABLE;
  return symbolText(String.fromCharCode(code < 0x100 && fontTable(font) ? 0xf000 + code : code), undefined, font);
}