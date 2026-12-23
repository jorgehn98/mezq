/**
 * The canonical text every extractor builds (KNW-D2): NFC, one space for each run of white space,
 * blocks (headings, paragraphs, table rows) joined by a blank line, and nothing the reader does not
 * see (repeated page headers, deleted revisions, field codes). Offsets of chunks and citations point
 * into it, so it is built once, here, and stored as built.
 */

export type SourceFormat = 'pdf' | 'docx' | 'txt';

/**
 * How headings are recognized in text without structure (PDF without bookmarks, TXT): the
 * organization's documents (numbered headings, `3.1 Responsabilidades`), or the corpus' sources,
 * each with its own numbering (stage E2 design: EUR-Lex articles, EudraLex chapters, ICH decimal
 * sections). DOCX headings come from the document's styles whatever the profile.
 */
export type AnchorProfile = 'document' | 'eurlex-articles' | 'eudralex-numbered' | 'ich-decimal';
export const ANCHOR_PROFILES: readonly AnchorProfile[] = ['document', 'eurlex-articles', 'eudralex-numbered', 'ich-decimal'];

/** A heading, a paragraph or a table row of the canonical text, in reading order. */
export interface Block {
  kind: 'heading' | 'paragraph' | 'row';
  /** Offsets in the canonical text, end excluded. */
  start: number;
  end: number;
  /** Headings only: 1 is the top level. */
  level?: number;
  /**
   * Headings only: recognized by its numbering (the anchor profile, in text or a PDF without
   * bookmarks), not declared by the document (a DOCX style, a PDF bookmark). Only these can turn out
   * to be the numbered steps of a procedure (KNW-D4).
   */
  inferred?: boolean;
  /** PDF: the physical page (1-based) the block is on; a paragraph that crosses pages is two blocks. */
  page?: number;
  /** DOCX and TXT: the block's number in the document (1-based), the anchor of a citation. */
  paragraph?: number;
}

/** A PDF page: its physical number, the label printed on it (PageLabels), and its span of the text. */
export interface Page {
  number: number;
  label: string | null;
  start: number;
  end: number;
}

/**
 * What an extraction produced. `requires_ocr`: no text at all (a scan; Mezq has no OCR in V1), never
 * indexed as if it had text. `with_gaps`: some PDF pages have no text layer (`pagesWithoutText`).
 */
export interface Extraction {
  format: SourceFormat;
  status: 'complete' | 'with_gaps' | 'requires_ocr';
  text: string;
  blocks: Block[];
  /** PDF only. */
  pages: Page[] | null;
  pagesWithoutText: number[];
}

/**
 * A document the extraction refuses, with a code safe to store and show (never its content):
 * `extraction_limits` past the caps, `*_unreadable` when the parser cannot read it, and the second
 * structural layer's `pdf_*` codes (DOC-D8 already refused these at the scan; pdf.js checks again).
 */
export class ExtractionError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'ExtractionError';
    this.code = code;
  }

  /** Whether the second structural layer refused active content (the scan's codes), not a document it cannot read. */
  get activeContent(): boolean {
    return ACTIVE_CONTENT.has(this.code);
  }
}

/** The second structural layer's refusals: the same codes DOC-D8 gives at the scan. */
const ACTIVE_CONTENT = new Set(['pdf_encrypted', 'pdf_javascript', 'pdf_launch', 'pdf_embedded_file', 'pdf_xfa', 'pdf_active_content']);

/** Most pages of one PDF and characters of one canonical text: past them a document is refused, never cut. */
export const MAX_PAGES = 2_000;
export const MAX_CHARS = 5_000_000;

// Characters nobody sees: the soft hyphen, zero-width characters, direction marks, variation
// selectors, the byte order mark, and the tags that can hide a whole sentence from the reader.
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\ufff9-\ufffb]/gu;
// Private use: a character only its own font can show, so on the page and unreadable here.
const PRIVATE = /\p{Co}/gu;
// C0 and C1 controls other than tab and line feed.
// eslint-disable-next-line no-control-regex -- removing control characters is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * One block's text as stored: NFC, controls and invisible characters out, U+FFFD where a character
 * cannot be read, spaces collapsed, lines trimmed.
 */
export function clean(raw: string): string {
  return raw
    .replace(INVISIBLE, '')
    .normalize('NFC')
    .replace(PRIVATE, '\ufffd')
    .replace(CONTROL, ' ')
    .split('\n')
    .map((line) => line.replace(/[\t \u00a0\u2000-\u200a\u202f\u205f\u3000]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}

/** The signs an exponent is written with, and their superscript characters. */
const SUPERSCRIPTS = new Map([...'0123456789+-−–'].map((c, i): [string, string] => [c, '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁻'.charAt(i)]));

/**
 * Text put together piece by piece with its raised runs written so that 10⁶ never reads 106
 * (KNW-D2): digits and signs as superscript characters; anything else as it is, after a `^` when it
 * holds a digit and follows a letter or a digit directly (`10^2n`, but `1er`).
 */
export class ExponentText {
  #text = '';
  /** The last characters of the text, kept apart: reading them from it would cost its whole length. */
  #end = '';
  #raised = '';

  get length(): number {
    return this.#text.length + this.#raised.length;
  }

  add(text: string, raised = false): void {
    if (raised) {
      this.#raised += text;
      return;
    }
    this.#settle();
    this.#put(text);
  }

  #put(text: string): void {
    this.#text += text;
    this.#end = (this.#end + text.slice(-2)).slice(-2);
  }

  #settle(): void {
    const raised = this.#raised;
    this.#raised = '';
    const core = raised.trim();
    if (core === '') return this.#put(raised);
    const at = raised.indexOf(core);
    // A sign may be set apart from its number, as formulas do.
    const exponent = /^(?:[\d+\-−–]+|[+\-−–]\s+\d+)$/.test(core);
    const after = at === 0 && /\d/.test(core) && /[\p{L}\p{N}]$/u.test(this.#end);
    const written = exponent ? Array.from(core, (c) => SUPERSCRIPTS.get(c) ?? '').join('') : after ? `^${core}` : core;
    this.#put(raised.slice(0, at) + written + raised.slice(at + core.length));
  }

  /** The end of the text, enough to tell what goes beside it. */
  get end(): string {
    this.#settle();
    return this.#end;
  }

  toString(): string {
    this.#settle();
    return this.#text;
  }
}

/** Builds the canonical text block by block, keeping each block's offsets and the caps. */
export class TextBuilder {
  text = '';
  readonly blocks: Block[] = [];

  /** Adds a block unless it is empty once cleaned; returns it. */
  add(raw: string, block: Omit<Block, 'start' | 'end'>): Block | undefined {
    const value = clean(raw);
    if (value === '') return undefined;
    if (this.text !== '') this.text += '\n\n';
    const start = this.text.length;
    this.text += value;
    if (this.text.length > MAX_CHARS) throw new ExtractionError('extraction_limits');
    const added = { ...block, start, end: this.text.length };
    this.blocks.push(added);
    return added;
  }
}

type HeadingRule = { pattern: RegExp; level: (match: RegExpExecArray) => number };

/** A numbered heading: `3`, `3.1` or `3.1.2`, then a capitalized title without a final stop, on a line of its own. */
const NUMBERED: HeadingRule = {
  pattern: /^(\d{1,2}(?:\.\d{1,2}){0,3})\.?\s+(?=\p{Lu})[^\n]{1,150}(?<![.;:,])$/u,
  level: (m) => (m[1] as string).split('.').length,
};

const RULES: Record<AnchorProfile, HeadingRule[]> = {
  document: [NUMBERED],
  'ich-decimal': [NUMBERED],
  'eurlex-articles': [
    { pattern: /^(?:TITLE|CHAPTER|SECTION|TÍTULO|CAPÍTULO|SECCIÓN)\s+[IVXLC\d]+\b[^\n]{0,150}$/iu, level: () => 1 },
    { pattern: /^(?:Article|Artículo)\s+\d+[a-z]?$/iu, level: () => 2 },
  ],
  'eudralex-numbered': [
    { pattern: /^(?:Chapter|Capítulo|Annex|Anexo)\s+\d+\b[^\n]{0,150}$/iu, level: () => 1 },
    { pattern: /^(?:Principle|Principio)$/iu, level: () => 2 },
    NUMBERED,
  ],
};

/** The heading level of a line by the profile's numbering, or undefined for body text. */
export function headingLevel(line: string, profile: AnchorProfile): number | undefined {
  for (const rule of RULES[profile]) {
    const match = rule.pattern.exec(line);
    if (match) return rule.level(match);
  }
  return undefined;
}

/** A key that compares two headings or repeated lines by their words: lower case, one space, NFC. */
export const lineKey = (line: string) => clean(line).toLowerCase();