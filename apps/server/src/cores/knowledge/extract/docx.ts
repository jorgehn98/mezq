import type { ZipArchive } from '../../../kernel/files.ts';
import { wordParts } from '../../../kernel/ooxml.ts';
import { XmlError, xmlEvents, type XmlEvent } from '../../../kernel/xml.ts';
import { ExtractionError, TextBuilder, type Extraction } from './text.ts';

/**
 * The DOCX reader (KNW-D2): the WordprocessingML subset that carries a document's visible text,
 * read with the kernel's tokenizer from an archive openZip already verified whole. Paragraphs
 * (`w:p`) and their style (`w:pStyle`, `w:outlineLvl`), text (`w:t`), tabs, breaks, and tables
 * (`w:tbl`, one block per row, cells joined by ` | `). What a reader of the document does not see
 * is left out: deleted and moved-away revisions (`w:del`, `w:delText`, `w:moveFrom`), field codes
 * (`w:instrText`; the field's result stays), hidden runs (`w:vanish`) and the fallback branch of
 * `mc:AlternateContent`, which repeats the chosen one. Insertions under revision are read as
 * accepted. Headers, footers, footnotes and comments are other parts, not read in V1.
 */

const WORDML = new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main']);
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

type Open = Extract<XmlEvent, { type: 'open' }>;
const isWord = (event: { uri: string | null }) => event.uri !== null && WORDML.has(event.uri);
const wordAttr = (event: Open, local: string) => event.attributes.find((a) => a.local === local && a.uri !== null && WORDML.has(a.uri))?.value;
/** `w:val` of an on/off property: absent, `1`, `true` or `on` is on. */
const isOn = (event: Open) => !/^(?:0|false|off)$/i.test(wordAttr(event, 'val') ?? 'true');

/** Elements whose text the reader of the document never sees. */
const UNSEEN = new Set(['del', 'moveFrom', 'delText', 'instrText', 'delInstrText', 'sdtPr', 'rPr', 'pPr']);

function* events(xml: string): Generator<XmlEvent> {
  try {
    yield* xmlEvents(xml);
  } catch (error) {
    if (error instanceof XmlError) throw new ExtractionError('docx_unreadable');
    throw error;
  }
}

/** The part named `name`, compared without case as openZip does, or undefined. */
function part(archive: ZipArchive, name: string): string | undefined {
  const entry = archive.entries.find((e) => e.name.toLowerCase() === name);
  return entry ? archive.read(entry.name).toString('utf8') : undefined;
}

/**
 * Heading level of each paragraph style (1 is the top): its own `w:outlineLvl` (0-based, 9 is body
 * text), else its built-in name (`heading N`, which Word stores in English whatever the language,
 * or `Title`), else its parent's (`w:basedOn`).
 */
function headingStyles(xml: string | undefined): Map<string, number> {
  const styles = new Map<string, { name?: string; outline?: number; basedOn?: string }>();
  if (xml !== undefined) {
    let current: { name?: string; outline?: number; basedOn?: string } | undefined;
    for (const event of events(xml)) {
      if (event.type !== 'open' || !isWord(event)) continue;
      if (event.local === 'style') {
        const id = wordAttr(event, 'styleId');
        current = wordAttr(event, 'type') === 'paragraph' && id !== undefined ? {} : undefined;
        if (current && id !== undefined) styles.set(id, current);
      } else if (current && event.local === 'name') current.name = wordAttr(event, 'val');
      else if (current && event.local === 'basedOn') current.basedOn = wordAttr(event, 'val');
      else if (current && event.local === 'outlineLvl') current.outline = Number(wordAttr(event, 'val'));
    }
  }
  const levels = new Map<string, number>();
  const levelOf = (id: string, seen: Set<string>): number | undefined => {
    const style = styles.get(id);
    if (!style || seen.has(id)) return undefined;
    seen.add(id);
    if (style.outline !== undefined && Number.isInteger(style.outline)) return style.outline >= 0 && style.outline < 9 ? style.outline + 1 : undefined;
    const named = /^heading ([1-9])$/i.exec(style.name ?? '');
    if (named) return Number(named[1]);
    if (/^title$/i.test(style.name ?? '')) return 1;
    return style.basedOn === undefined ? undefined : levelOf(style.basedOn, seen);
  };
  for (const id of styles.keys()) {
    const level = levelOf(id, new Set());
    if (level !== undefined) levels.set(id, level);
  }
  return levels;
}

interface Paragraph {
  text: string;
  style?: string;
  outline?: number;
}

/** Reads the main document part of a verified DOCX archive into the canonical text. */
export function extractDocx(archive: ZipArchive): Extraction {
  const parts = wordParts(archive);
  const xml = parts && part(archive, parts.main);
  if (!parts || xml === undefined) throw new ExtractionError('docx_unreadable');
  const headings = headingStyles(part(archive, parts.styles));
  const builder = new TextBuilder();
  let number = 0;
  const emit = (text: string, kind: 'heading' | 'paragraph' | 'row', level?: number) => {
    if (builder.add(text, { kind, paragraph: number + 1, ...(level === undefined ? {} : { level }) })) number++;
  };

  // Open elements, innermost last, to know a tab's or a break's parent and when an unseen part ends.
  const stack: { uri: string | null; local: string }[] = [];
  let unseen = 0;
  let hiddenRun = false;
  const paragraphs: Paragraph[] = [];
  // Tables being read, innermost last: the cells of the current row and the text of the current cell.
  const tables: { cells: string[]; cell: string[] }[] = [];
  const append = (text: string) => {
    const p = paragraphs.at(-1);
    if (p && unseen === 0 && !hiddenRun) p.text += text;
  };
  const parent = () => stack.at(-2);

  for (const event of events(xml)) {
    if (event.type === 'open') {
      stack.push({ uri: event.uri, local: event.local });
      const word = isWord(event);
      if ((word && UNSEEN.has(event.local)) || (event.uri === MC && event.local === 'Fallback')) unseen++;
      if (word) {
        const inRun = parent()?.local === 'r';
        switch (event.local) {
          case 'p':
            paragraphs.push({ text: '' });
            break;
          case 'pStyle':
            if (parent()?.local === 'pPr' && paragraphs.at(-1)) (paragraphs.at(-1) as Paragraph).style = wordAttr(event, 'val');
            break;
          case 'outlineLvl':
            if (parent()?.local === 'pPr' && paragraphs.at(-1)) (paragraphs.at(-1) as Paragraph).outline = Number(wordAttr(event, 'val'));
            break;
          case 'r':
            hiddenRun = false;
            break;
          case 'vanish':
            // Hidden text of a run (in its properties); a paragraph mark's own vanish hides no text.
            if (parent()?.local === 'rPr' && stack.at(-3)?.local === 'r' && isOn(event)) hiddenRun = true;
            break;
          case 'tab':
            if (inRun) append('\t');
            break;
          case 'br':
          case 'cr':
            if (inRun) append('\n');
            break;
          case 'noBreakHyphen':
            if (inRun) append('-');
            break;
          case 'tbl':
            tables.push({ cells: [], cell: [] });
            break;
          case 'tc':
            if (tables.at(-1)) (tables.at(-1) as { cell: string[] }).cell = [];
            break;
        }
      }
    } else if (event.type === 'text') {
      const top = stack.at(-1);
      if (top && isWord(top) && top.local === 't') append(event.text);
    } else {
      const closed = stack.pop();
      if (!closed) continue;
      const word = isWord(closed);
      if ((word && UNSEEN.has(closed.local)) || (closed.uri === MC && closed.local === 'Fallback')) unseen--;
      if (!word) continue;
      if (closed.local === 'r') hiddenRun = false;
      else if (closed.local === 'p') {
        const p = paragraphs.pop() as Paragraph;
        const table = tables.at(-1);
        if (table) table.cell.push(p.text);
        else {
          const outline = p.outline !== undefined && Number.isInteger(p.outline) && p.outline >= 0 && p.outline < 9 ? p.outline + 1 : undefined;
          const level = outline ?? (p.style === undefined ? undefined : headings.get(p.style));
          emit(p.text, level === undefined ? 'paragraph' : 'heading', level);
        }
      } else if (closed.local === 'tc') {
        const table = tables.at(-1);
        if (table) table.cells.push(table.cell.join(' ').replace(/\s+/g, ' ').trim());
      } else if (closed.local === 'tr') {
        const table = tables.at(-1);
        if (!table) continue;
        // Every cell keeps its place (an empty one between its separators); a row with nothing is left out.
        const row = table.cells.some((c) => c !== '') ? table.cells.join(' | ') : '';
        table.cells = [];
        // A table inside a cell is read into that cell, row after row.
        const outer = tables.at(-2);
        if (outer) outer.cell.push(row);
        else emit(row, 'row');
      } else if (closed.local === 'tbl') tables.pop();
    }
  }
  const text = builder.text;
  return { format: 'docx', status: text === '' ? 'requires_ocr' : 'complete', text, blocks: builder.blocks, pages: null, pagesWithoutText: [] };
}
