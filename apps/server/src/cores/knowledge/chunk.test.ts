import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { chunk, chunkId, embeddingText, MAX_TOKENS } from './chunk.ts';
import { openZip } from '../../kernel/files.ts';
import { DOCX_ZIP_LIMITS, extract as extractWith, type Block, type Extraction, type AnchorProfile, type SourceFormat } from './extract/index.ts';

/** As the isolated task runs it, here in the test's own process. */
const extract = (bytes: Uint8Array, format: SourceFormat, profile: AnchorProfile) => extractWith(bytes, format, profile, (b) => openZip(b, DOCX_ZIP_LIMITS));

const fixture = (name: string) => readFileSync(new URL(`./testing/fixtures/${name}`, import.meta.url));

/** An extraction of DOCX-like blocks from [kind, text, level?] triples. */
function blocks(...items: [Block['kind'], string, number?][]): Extraction {
  let text = '';
  const out: Block[] = [];
  items.forEach(([kind, value, level], i) => {
    if (text) text += '\n\n';
    out.push({ kind, start: text.length, end: text.length + value.length, paragraph: i + 1, ...(level ? { level } : {}) });
    text += value;
  });
  return { format: 'docx', status: 'complete', text, blocks: out, pages: null, pagesWithoutText: [] };
}

describe('chunk', () => {
  it('opens a chunk at each heading, with the headings above it as its section path and its pages', async () => {
    const x = await extract(fixture('libreoffice.pdf'), 'pdf', 'document');
    const chunks = chunk(x);
    expect(chunks.map((c) => [c.sectionPath.join(' › '), c.pageLabelStart, c.pageLabelEnd, x.text.slice(c.start, c.end).slice(0, 24)])).toEqual([
      ['', 'i', 'i', 'Procedimiento de investi'],
      ['1 Objeto', '1', '1', '1 Objeto\n\nEste procedimi'],
      ['2 Alcance', '1', '1', '2 Alcance\n\nAplica a las '],
      ['3 Responsabilidades › 3.1 Garantía de calidad', '2', '2', '3 Responsabilidades\n\n3.1'],
      ['3 Responsabilidades › 3.2 Producción', '2', '2', '3.2 Producción\n\nProducci'],
      ['4 Tendencias', '3', '3', '4 Tendencias\n\nEl gráfico'],
    ]);
    expect(chunks.map((c) => [c.ordinal, c.pageStart, c.pageEnd])).toEqual([
      [0, 1, 1],
      [1, 2, 2],
      [2, 2, 2],
      [3, 3, 3],
      [4, 3, 3],
      [5, 4, 4],
    ]);
  });

  it('keeps DOCX paragraph numbers as anchors and gives the same chunks every time', async () => {
    const x = await extract(fixture('libreoffice.docx'), 'docx', 'document');
    const chunks = chunk(x);
    expect(chunks.map((c) => [c.paragraphStart, c.paragraphEnd, c.pageStart])).toEqual([
      [1, 2, null],
      [3, 5, null],
      [6, 7, null],
      [8, 10, null],
      [11, 15, null],
      [16, 18, null],
    ]);
    expect(chunk(x)).toEqual(chunks);
  });

  it('fills a chunk to its target and cuts a block longer than a chunk at sentence ends', () => {
    const sentence = 'La temperatura de la cámara superó el límite durante la noche. ';
    const long = sentence.repeat(80).trim();
    const x = blocks(['heading', 'Objeto', 1], ['paragraph', long], ['paragraph', 'Final.']);
    const chunks = chunk(x);
    for (const c of chunks) {
      expect(c.tokens).toBeLessThanOrEqual(MAX_TOKENS);
      const content = x.text.slice(c.start, c.end);
      // Every cut falls after a full stop: no chunk starts or ends inside a sentence.
      expect(content.startsWith('Objeto') || content.startsWith('La temperatura')).toBe(true);
      expect(content.endsWith('.')).toBe(true);
      expect(c.sectionPath).toEqual(['Objeto']);
    }
    // Together the chunks cover the text, nothing lost, nothing repeated: only white space between them.
    expect(chunks[0]?.start).toBe(0);
    expect(chunks.at(-1)?.end).toBe(x.text.length);
    chunks.slice(1).forEach((c, i) => expect(x.text.slice((chunks[i] as { end: number }).end, c.start)).toMatch(/^\s*$/));
    expect(chunks.length).toBeGreaterThan(2);
  });

  it('gives a document without text no chunks', () => {
    expect(chunk({ format: 'pdf', status: 'requires_ocr', text: '', blocks: [], pages: [], pagesWithoutText: [1] })).toEqual([]);
  });

  it('replaces a heading’s deeper path when a heading of its level or above comes', () => {
    const x = blocks(['heading', 'A', 1], ['heading', 'A.1', 2], ['paragraph', 'uno'], ['heading', 'B', 1], ['paragraph', 'dos'], ['heading', 'B.1.1', 3], ['paragraph', 'tres']);
    expect(chunk(x).map((c) => c.sectionPath)).toEqual([['A', 'A.1'], ['B'], ['B', 'B.1.1']]);
  });
});

describe('chunkId', () => {
  it('is a version 8 UUID determined by source, pipeline version and ordinal', () => {
    const id = chunkId('document_version', '4a7d0f6e-55b0-4d1f-9d4c-2b8f5f4b1a10', 1, 0);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(chunkId('document_version', '4a7d0f6e-55b0-4d1f-9d4c-2b8f5f4b1a10', 1, 0)).toBe(id);
    expect(new Set([id, chunkId('document_version', '4a7d0f6e-55b0-4d1f-9d4c-2b8f5f4b1a10', 1, 1), chunkId('document_version', '4a7d0f6e-55b0-4d1f-9d4c-2b8f5f4b1a10', 2, 0)]).size).toBe(3);
  });
});

describe('embeddingText', () => {
  it('prefixes the source and its section path', () => {
    expect(embeddingText('PNT-QA-014.pdf', ['3 Responsabilidades', '3.1 Garantía de calidad'], 'Texto.')).toBe('PNT-QA-014.pdf › 3 Responsabilidades › 3.1 Garantía de calidad\n\nTexto.');
  });
});