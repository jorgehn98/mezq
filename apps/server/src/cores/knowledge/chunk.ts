import { createHash } from 'node:crypto';
import type { Block, Extraction } from './extract/index.ts';

/**
 * The version of extraction and chunking together (KNW-D4). A change to either that moves offsets or
 * chunk boundaries raises it: chunk ids derive from it, so a new version replaces a source's chunks
 * instead of mixing with them.
 */
export const PIPELINE_VERSION = 3;

/** A chunk aims at about 450 estimated tokens and never passes 500 (stage E2 design: 400 to 500). */
export const TARGET_TOKENS = 450;
export const MAX_TOKENS = 500;
/** About four characters per token in Spanish and English text: an estimate, not a tokenizer. */
const CHARS_PER_TOKEN = 4;
export const estimateTokens = (characters: number) => Math.ceil(characters / CHARS_PER_TOKEN);

/** A span of the canonical text with the anchors a citation needs (KNW-D4). */
export interface Chunk {
  ordinal: number;
  /** Offsets in the canonical text, end excluded; the content is exactly that slice. */
  start: number;
  end: number;
  /** Headings above the chunk, outermost first. */
  sectionPath: string[];
  /** PDF: first and last physical page and their printed labels. */
  pageStart: number | null;
  pageEnd: number | null;
  pageLabelStart: string | null;
  pageLabelEnd: string | null;
  /** DOCX and TXT: first and last block number. */
  paragraphStart: number | null;
  paragraphEnd: number | null;
  tokens: number;
}

/** Most characters of a chunk: MAX_TOKENS at the estimate's rate. */
const MAX_CHARS_PER_CHUNK = MAX_TOKENS * CHARS_PER_TOKEN;

/**
 * Words that end in a stop without ending a sentence, lower case and without their last stop
 * (Spanish and English): `p. ej.`, `etc.`, `Fig.`, `No.`, `Sr.`, `Dra.`, `e.g.`, `i.e.` and the like.
 * A single letter (an initial, `J. García`) is never a sentence end either.
 */
const ABBREVIATIONS = new Set([
  'p', 'ej', 'etc', 'fig', 'figs', 'no', 'nº', 'núm', 'num', 'sr', 'sra', 'srta', 'dr', 'dra', 'ud', 'uds', 'pág', 'págs', 'art', 'arts',
  'apdo', 'cap', 'vol', 'ed', 'aprox', 'máx', 'mín', 'cf', 'vs', 'e.g', 'i.e', 'mr', 'mrs', 'ms', 'st', 'approx', 'max', 'min', 'sec',
]);

/** The longest abbreviation worth checking: a longer word before a stop is a word, not one of them. */
const MAX_ABBREVIATION = 8;

/**
 * Whether the word ending at `end` (excluded) of `text` is an abbreviation with its stop or an
 * initial (`J.`), read backwards only to the space before it and at most MAX_ABBREVIATION + 1
 * characters, so judging every candidate costs the same however long the words around it are.
 */
function abbreviationBefore(text: string, end: number): boolean {
  if (text[end - 1] !== '.') return false;
  let from = end - 1;
  while (from > 0 && end - 1 - from <= MAX_ABBREVIATION && !/\s/.test(text[from - 1] as string)) from--;
  if (end - 1 - from > MAX_ABBREVIATION) return false;
  const word = text.slice(from, end - 1).replace(/^[(«"'¿¡]+/u, '').toLowerCase();
  return ABBREVIATIONS.has(word) || /^\p{L}$/u.test(word);
}

/**
 * Where to cut `room` characters or fewer of `text` from `at`: after the last sentence end (or line
 * break) in the second half of the room, else at the last space there that does not follow an
 * abbreviation, else at the last space there, else at the room's end. Never after an abbreviation as
 * a sentence end, never between the two halves of a surrogate pair. Never 0. Linear in the room.
 */
function cutLength(text: string, at: number, room: number): number {
  const end = Math.min(text.length, at + room);
  const floor = at + Math.floor(room / 2);
  let cut = -1;
  // From the end backwards: the first fit found is the last one.
  for (let i = end - 1; i >= floor && cut < 0; i--) {
    const c = text[i] as string;
    if (c === '\n' || (/[!?;:]/.test(c) && /\s/.test(text[i + 1] ?? '')) || (c === '.' && /\s/.test(text[i + 1] ?? '') && !abbreviationBefore(text, i + 1))) cut = i + 1;
  }
  if (cut < 0) {
    let space = -1;
    for (let i = end - 1; i > floor; i--) {
      if (text[i] !== ' ') continue;
      if (space < 0) space = i;
      if (!abbreviationBefore(text, i)) {
        cut = i;
        break;
      }
    }
    if (cut < 0) cut = space;
  }
  cut = cut < 0 ? end : cut;
  // The character after the cut: a low surrogate would leave its pair split.
  const next = text.charCodeAt(cut);
  if (next >= 0xdc00 && next <= 0xdfff) cut -= 1;
  return Math.max(1, cut - at);
}
/**
 * Tells a numbered step of a procedure («1 Abrir la válvula», which the anchor profile reads as a
 * heading) from a section heading («6 Registros») by the numbering of top-level sections: a number
 * that continues the sections (greater than the last) is a section; one that goes back (a list
 * restarting at 1 under «5 Procedimiento») starts a list of steps, and the next numbers continue it.
 * When a step's number is also the next section's, the shorter text (four words or fewer) is the
 * section. Only top-level numbers (`6`, not `6.1`) are judged; a subsection ends any list. Only
 * headings inferred from their numbering pass through here: a DOCX style or a PDF bookmark is kept.
 */
function numbering() {
  let section = 0;
  let step = 0;
  return (heading: string): 'section' | 'step' => {
    const match = /^(\d{1,3})\.?\s+(\S.*)$/su.exec(heading);
    if (!match) {
      step = 0;
      return 'section';
    }
    const n = Number(match[1]);
    const short = (match[2] as string).trim().split(/\s+/).length <= 4;
    if (step > 0 && n === step + 1 && !(n === section + 1 && short)) {
      step = n;
      return 'step';
    }
    if (section === 0 || n > section) {
      section = n;
      step = 0;
      return 'section';
    }
    step = n;
    return 'step';
  };
}

/** The end of a line of a contents page: its page number, with whatever leads to it. */
const CONTENTS_PAGE = /([\s.·…_]+)(?:\d{1,4}|[ivxlc]{1,7})$/iu;

/**
 * The inferred headings that are lines of a contents page (KNW-D4), by their start: those that end in
 * a page number after leader dots, or that without it repeat a heading that comes later. Read as
 * sections they would take the numbers of the real ones, which would then pass for steps.
 */
function contentsLines({ text, blocks }: Extraction): Set<number> {
  const lines = new Set<number>();
  const later = new Set<string>();
  for (const block of blocks.toReversed()) {
    if (block.kind !== 'heading' || !block.inferred) continue;
    const heading = text.slice(block.start, block.end).toLowerCase();
    const end = CONTENTS_PAGE.exec(heading);
    if (end && (/[.·_]{3}|…/.test((end[1] as string).replace(/\s/g, '')) || later.has(heading.slice(0, end.index)))) lines.add(block.start);
    later.add(heading);
  }
  return lines;
}

/**
 * Splits an extraction into chunks by its structure (KNW-D4): a heading opens a chunk and leads it
 * (a run of headings shares one, cut by size), body text follows while the chunk stays within
 * MAX_TOKENS, checked before each piece is added, and the chunk closes once it reaches
 * TARGET_TOKENS. A block that does not fit is cut at sentence ends, its first piece kept with the
 * headings before it. Numbered steps and the lines of a contents page are body text (numbering() and
 * contentsLines() above). Deterministic and linear in
 * the blocks: the open chunk is a few counters. A document without text gives none.
 */
export function chunk(extraction: Extraction): Chunk[] {
  const { text, pages } = extraction;
  const chunks: Chunk[] = [];
  const kindOf = numbering();
  const contents = contentsLines(extraction);
  // Headings in effect, by level: path[level - 1] ('' where a level was skipped).
  const path: string[] = [];
  const label = (page: number | undefined) => (page === undefined ? null : (pages?.[page - 1]?.label ?? null));

  // The open chunk: its start (-1: none), its first and last block, how many body pieces it has, and
  // the section path when its first body piece came.
  let start = -1;
  let end = -1;
  let first: Block | undefined;
  let last: Block | undefined;
  let body = 0;
  let bodyPath: string[] = [];

  const flush = () => {
    if (start < 0 || !first || !last) return;
    chunks.push({
      ordinal: chunks.length,
      start,
      end,
      sectionPath: body > 0 ? bodyPath : path.filter((h) => h !== ''),
      pageStart: first.page ?? null,
      pageEnd: last.page ?? null,
      pageLabelStart: label(first.page),
      pageLabelEnd: label(last.page),
      paragraphStart: first.paragraph ?? null,
      paragraphEnd: last.paragraph ?? null,
      tokens: estimateTokens(end - start),
    });
    start = -1;
    body = 0;
    first = last = undefined;
  };
  const add = (block: Block, from: number, to: number, isBody: boolean) => {
    if (start < 0) {
      start = from;
      first = block;
    }
    end = to;
    last = block;
    if (isBody && body++ === 0) bodyPath = path.filter((h) => h !== '');
  };
  // Room left in the open chunk for text starting at `from`.
  const room = (from: number) => (start < 0 ? MAX_CHARS_PER_CHUNK : MAX_CHARS_PER_CHUNK - (from - start));

  for (const block of extraction.blocks) {
    // Only a heading inferred from its numbering may be a step or a contents line; a declared one keeps its level.
    const heading =
      block.kind === 'heading' &&
      block.end - block.start <= MAX_CHARS_PER_CHUNK &&
      (!block.inferred || (!contents.has(block.start) && kindOf(text.slice(block.start, block.end)) === 'section'));
    if (heading) {
      if (body > 0 || block.end - block.start > room(block.start)) flush();
      const level = Math.max(1, block.level ?? 1);
      path.length = Math.min(path.length, level - 1);
      for (let i = path.length; i < level - 1; i++) path[i] = '';
      path[level - 1] = text.slice(block.start, block.end).replace(/\s+/g, ' ');
      add(block, block.start, block.end, false);
      continue;
    }
    let at = block.start;
    while (at < block.end) {
      const left = room(at);
      if (block.end - at <= left) {
        add(block, at, block.end, true);
        at = block.end;
      } else if (body > 0 || left < MAX_CHARS_PER_CHUNK / 4) {
        // No room worth cutting for here: the next chunk takes it.
        flush();
        continue;
      } else {
        const cut = cutLength(text, at, left);
        add(block, at, at + cut, true);
        at += cut;
        while (at < block.end && /\s/.test(text[at] as string)) at++;
        flush();
        continue;
      }
      if (estimateTokens(end - start) >= TARGET_TOKENS) flush();
    }
  }
  flush();
  return chunks;
}
/**
 * The chunk's id (KNW-D4): an RFC 9562 version 8 UUID from the SHA-256 of its source, pipeline
 * version and ordinal, so extracting the same source again gives the same ids and a repeated
 * delivery stores nothing twice.
 */
export function chunkId(sourceKind: string, sourceId: string, pipelineVersion: number, ordinal: number): string {
  const hash = createHash('sha256').update(`${sourceKind}\u0000${sourceId}\u0000${pipelineVersion}\u0000${ordinal}`).digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x80;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** What is embedded for a chunk: «source › section» and then its text (stage E2 design). */
export function embeddingText(title: string, sectionPath: readonly string[], content: string): string {
  return `${[title, ...sectionPath].join(' › ')}\n\n${content}`;
}