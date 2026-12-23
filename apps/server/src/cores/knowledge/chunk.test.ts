import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { chunk, chunkId, embeddingText, MAX_TOKENS } from './chunk.ts';
import { openZip } from '../../kernel/files.ts';
import { textPdf } from './testing/documents.ts';
import { DOCX_ZIP_LIMITS, extract as extractWith, type Block, type Extraction, type AnchorProfile, type SourceFormat } from './extract/index.ts';

/** As the isolated task runs it, here in the test's own process. */
const extract = (bytes: Uint8Array, format: SourceFormat, profile: AnchorProfile) => extractWith(bytes, format, profile, (b) => openZip(b, DOCX_ZIP_LIMITS));

const fixture = (name: string) => readFileSync(new URL(`./testing/fixtures/${name}`, import.meta.url));

/** An extraction of DOCX-like blocks from [kind, text, level?, inferred?] tuples (inferred: a heading by its numbering). */
function blocks(...items: [Block['kind'], string, number?, boolean?][]): Extraction {
  let text = '';
  const out: Block[] = [];
  items.forEach(([kind, value, level, inferred], i) => {
    if (text) text += '\n\n';
    out.push({ kind, start: text.length, end: text.length + value.length, paragraph: i + 1, ...(level ? { level } : {}), ...(inferred ? { inferred } : {}) });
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

  it('keeps every chunk under the limit, a run of headings included, in time linear in the blocks', () => {
    const x = blocks(...Array.from({ length: 10_000 }, (_, i): [Block['kind'], string, number] => ['heading', `Sección ${i + 1} del anexo de cualificación`, 2]));
    const started = performance.now();
    const chunks = chunk(x);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(chunks.length).toBeGreaterThan(100);
    expect(Math.max(...chunks.map((c) => c.tokens))).toBeLessThanOrEqual(MAX_TOKENS);
    expect(chunks.map((c) => c.tokens)).toEqual(chunks.map((c) => Math.ceil((c.end - c.start) / 4)));
  });

  it('keeps a heading with the start of a paragraph longer than a chunk, cut at sentence ends, all under the limit', () => {
    const long = 'La cámara superó el límite de temperatura durante la noche del lote. '.repeat(29).trim();
    expect(long.length).toBeGreaterThanOrEqual(1_990);
    const x = blocks(['heading', 'Objeto', 1], ['paragraph', long]);
    const chunks = chunk(x);
    expect(chunks.length).toBe(2);
    expect(x.text.slice(chunks[0]?.start, chunks[0]?.end).startsWith('Objeto\n\nLa cámara')).toBe(true);
    for (const c of chunks) {
      expect(c.tokens).toBeLessThanOrEqual(MAX_TOKENS);
      expect(x.text.slice(c.start, c.end).endsWith('.')).toBe(true);
    }
  });

  it('reads the numbered steps of a procedure as its text, not as sections, and the next section as one', () => {
    const x = blocks(
      ['heading', '5 Procedimiento', 1, true],
      ['heading', '1 Abrir la válvula de purga', 1, true],
      ['heading', '2 Registrar la temperatura en el formulario', 1, true],
      ['heading', '3 Cerrar la válvula', 1, true],
      ['heading', '6 Registros', 1, true],
      ['paragraph', 'Se archivan con el lote.'],
    );
    const chunks = chunk(x);
    expect(chunks.map((c) => [c.sectionPath, x.text.slice(c.start, c.end).split('\n\n')[0]])).toEqual([
      [['5 Procedimiento'], '5 Procedimiento'],
      [['6 Registros'], '6 Registros'],
    ]);
  });

  it.each([
    ['leader dots', (title: string, page: number) => `${title} ${'.'.repeat(40)} ${page}`],
    ['spaced dots', (title: string, page: number) => `${title} . . . . . ${page}`],
    ['only its page number', (title: string, page: number) => `${title} ${page}`],
  ])('reads the lines of a contents page with %s as text, and the sections after it as sections', async (_, entry) => {
    const sections = ['1 Objeto', '2 Alcance', '2.1 Exclusiones', '3 Registros'];
    const pdf = textPdf([['Contenido', ...sections.map((s, i) => entry(s, i + 2))], sections.flatMap((s) => [s, `Texto de ${s.slice(2)}.`])]);
    const x = await extract(pdf, 'pdf', 'document');
    expect(chunk(x).map((c) => [c.pageStart, c.sectionPath])).toEqual([[1, []], [2, ['1 Objeto']], [2, ['2 Alcance']], [2, ['2 Alcance', '2.1 Exclusiones']], [2, ['3 Registros']]]);
  });

  it('keeps a section whose title ends in a number when no later heading has the rest of it', () => {
    const x = blocks(['heading', '1 Fase 2', 1, true], ['paragraph', 'Uno.'], ['heading', '2 Fase 3', 1, true], ['paragraph', 'Dos.']);
    expect(chunk(x).map((c) => c.sectionPath)).toEqual([['1 Fase 2'], ['2 Fase 3']]);
  });

  it('tells a step that reaches the next section’s number from that section by its length', () => {
    const steps = ['1 Abrir la válvula de purga', '2 Esperar diez minutos', '3 Leer el manómetro', '4 Anotar la lectura', '5 Cerrar la válvula'].map((s): [Block['kind'], string, number, boolean] => ['heading', s, 1, true]);
    const section = chunk(blocks(['heading', '5 Procedimiento', 1, true], ...steps, ['heading', '6 Registros', 1, true], ['paragraph', 'Se archivan.']));
    expect(section.map((c) => c.sectionPath)).toEqual([['5 Procedimiento'], ['6 Registros']]);
    const step = chunk(blocks(['heading', '5 Procedimiento', 1, true], ...steps, ['heading', '6 Retirar las muestras de la cámara', 1, true], ['paragraph', 'Se archivan.']));
    expect(step.map((c) => c.sectionPath)).toEqual([['5 Procedimiento']]);
  });

  it('keeps the level a document declares (a DOCX style, a PDF bookmark), numbers or not', () => {
    const x = blocks(['heading', '5 Procedimiento', 1], ['heading', '1 Preparación', 2], ['paragraph', 'Se reúnen los equipos.']);
    expect(chunk(x).map((c) => c.sectionPath)).toEqual([['5 Procedimiento', '1 Preparación']]);
  });

  it('never cuts a long paragraph after an abbreviation or an initial', () => {
    const sentence = 'Se revisan los equipos, p. ej. la cámara, la balanza, etc. y el registro de la Dra. Ruiz y el Sr. Gil según la Fig. 3 y el No. 12 del anexo, e.g. el lote, i.e. el que firmó J. García.';
    const x = blocks(['paragraph', Array.from({ length: 14 }, () => sentence).join(' ')]);
    const chunks = chunk(x);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks.slice(0, -1)) expect(x.text.slice(c.start, c.end).endsWith('J. García.')).toBe(true);
  });

  it('judges abbreviations in time bounded by the text, after a long run without spaces too', () => {
    // 100 runs of 1 900 characters without a space, each followed by 100 abbreviations: about 220 KB,
    // 10 000 abbreviations, every window holding a long run and many candidates to judge.
    const x = blocks(['paragraph', Array.from({ length: 100 }, () => `${'x'.repeat(1_900)} ${'p. '.repeat(100)}`).join('').trim()]);
    const started = performance.now();
    const chunks = chunk(x);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(chunks.length).toBeGreaterThan(100);
  });

  it('falls back to a space that does not follow an abbreviation when a paragraph has no sentence end', () => {
    const x = blocks(['paragraph', Array.from({ length: 400 }, (_, i) => `medida ${i} vs. control p. ej. lote`).join(' ')]);
    const chunks = chunk(x);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks.slice(0, -1)) expect(x.text.slice(c.start, c.end)).not.toMatch(/(?:vs|p|ej)\.$/);
  });

  it('never splits a character outside the basic plane when it has to cut without a space', () => {
    // 2 001 characters of two UTF-16 units each, and no space or stop: a hard cut.
    const x = blocks(['paragraph', `a${'😀'.repeat(2_000)}`]);
    const chunks = chunk(x);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(x.text.slice(c.start, c.end).isWellFormed()).toBe(true);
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