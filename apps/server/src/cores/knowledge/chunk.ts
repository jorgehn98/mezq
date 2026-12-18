import { createHash } from 'node:crypto';
import type { Block, Extraction } from './extract/index.ts';

/**
 * The version of extraction and chunking together (KNW-D4). A change to either that moves offsets or
 * chunk boundaries raises it: chunk ids derive from it, so a new version replaces a source's chunks
 * instead of mixing with them.
 */
export const PIPELINE_VERSION = 1;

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

/** A piece of one block, after cutting a block longer than a chunk. */
type Piece = Block & { heading: boolean };

/** Cuts a block longer than MAX_TOKENS at sentence ends, else at a space, never inside a word if it can help it. */
function pieces(text: string, block: Block): Piece[] {
  const limit = MAX_TOKENS * CHARS_PER_TOKEN;
  if (block.end - block.start <= limit) return [{ ...block, heading: block.kind === 'heading' }];
  const out: Piece[] = [];
  let at = block.start;
  while (block.end - at > limit) {
    const window = text.slice(at, at + limit);
    const floor = Math.floor(limit / 2);
    let cut = -1;
    for (const m of window.matchAll(/[.!?;:](?=\s)|\n/g)) if (m.index >= floor) cut = m.index + 1;
    if (cut < 0) cut = window.lastIndexOf(' ') > floor ? window.lastIndexOf(' ') : limit;
    out.push({ ...block, start: at, end: at + cut, heading: false });
    at += cut;
    while (at < block.end && /\s/.test(text[at] as string)) at++;
  }
  if (at < block.end) out.push({ ...block, start: at, end: block.end, heading: false });
  return out;
}

/**
 * Splits an extraction into chunks by its structure (KNW-D4): a heading starts a chunk and leads it,
 * blocks follow while the chunk stays under MAX_TOKENS and closes once it reaches TARGET_TOKENS, and
 * a block longer than a chunk is cut at sentence ends. Deterministic: the same extraction gives the
 * same chunks. A document without text gives none.
 */
export function chunk(extraction: Extraction): Chunk[] {
  const { text, pages } = extraction;
  const chunks: Chunk[] = [];
  // Headings in effect, by level: path[level - 1].
  const path: string[] = [];
  let current: Piece[] = [];
  let currentPath: string[] = [];
  const tokensOf = (list: readonly Piece[]) => (list.length === 0 ? 0 : estimateTokens((list.at(-1) as Piece).end - (list[0] as Piece).start));
  const label = (page: number | undefined) => (page === undefined ? null : (pages?.[page - 1]?.label ?? null));

  const flush = () => {
    if (current.length === 0) return;
    const first = current[0] as Piece;
    const last = current.at(-1) as Piece;
    chunks.push({
      ordinal: chunks.length,
      start: first.start,
      end: last.end,
      sectionPath: current.some((p) => !p.heading) ? currentPath : [...path],
      pageStart: first.page ?? null,
      pageEnd: last.page ?? null,
      pageLabelStart: label(first.page),
      pageLabelEnd: label(last.page),
      paragraphStart: first.paragraph ?? null,
      paragraphEnd: last.paragraph ?? null,
      tokens: tokensOf(current),
    });
    current = [];
  };

  for (const block of extraction.blocks) {
    for (const piece of pieces(text, block)) {
      if (piece.heading) {
        // Headings lead the chunk they open; a run of them (3, then 3.1) opens one chunk together.
        if (current.some((p) => !p.heading)) flush();
        const level = Math.max(1, piece.level ?? 1);
        path.length = Math.min(path.length, level - 1);
        path[level - 1] = text.slice(piece.start, piece.end).replace(/\s+/g, ' ');
        // A heading that skips a level leaves no hole in the path.
        for (let i = 0; i < path.length; i++) path[i] ??= '';
        current.push(piece);
        continue;
      }
      if (current.some((p) => !p.heading) && tokensOf([...current, piece]) > MAX_TOKENS) flush();
      if (!current.some((p) => !p.heading)) currentPath = path.filter((h) => h !== '');
      current.push(piece);
      if (tokensOf(current) >= TARGET_TOKENS) flush();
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