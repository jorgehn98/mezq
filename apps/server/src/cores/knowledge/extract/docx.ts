import type { ZipArchive } from '../../../kernel/files.ts';
import { wordParts } from '../../../kernel/ooxml.ts';
import { XmlError, xmlEvents, type XmlEvent } from '../../../kernel/xml.ts';
import { beside, isMath, MathReader } from './docx-math.ts';
import { Numbering } from './docx-numbering.ts';
import { headingOf, Styles, takeRunProperty, type RunProperties } from './docx-styles.ts';
import { isOn, isWord, MC, wordAttr, wordCount } from './docx-xml.ts';
import { symbolOf, symbolText } from './symbols.ts';
import { ExponentText, ExtractionError, TextBuilder, type Extraction } from './text.ts';

/**
 * The DOCX reader (KNW-D2): the WordprocessingML subset that carries a document's visible text,
 * read with the kernel's tokenizer from an archive openZip already verified whole. Paragraphs
 * (`w:p`) with their style and their automatic number (`w:numPr`), text (`w:t`) with its exponents,
 * characters of symbol fonts (`w:sym`, or `w:t` in one of them), form checkboxes and drop-downs
 * (`w:ffData`), equations (`m:oMath`), tabs, breaks, and tables (`w:tbl`, one block per row, cells
 * joined by ` | `, each in its column). What a reader of the document does not see is left out:
 * deleted and moved-away revisions (`w:del`, `w:delText`, `w:moveFrom`), the properties a tracked
 * change replaced, field codes (`w:instrText`; the field's result stays), hidden runs (`w:vanish`,
 * their own or of their styles) and the fallback branch of `mc:AlternateContent`, which repeats the
 * chosen one. Insertions under revision are read as accepted. Headers, footers, footnotes and
 * comments are other parts, not read in V1.
 */

/** Elements whose text the reader of the document never sees. */
const UNSEEN = new Set(['del', 'moveFrom', 'delText', 'instrText', 'delInstrText', 'sdtPr', 'rPr', 'pPr']);

/** Most columns a table of Word has: what a merged cell may claim to span. */
const MAX_COLUMNS = 63;

/** The events of a part, none when the document does not have it. */
function* events(xml: string | undefined): Generator<XmlEvent> {
  try {
    if (xml !== undefined) yield* xmlEvents(xml);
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

interface Paragraph {
  text: ExponentText;
  /** The end of the equation just read, until the text that follows it comes. */
  equation: string;
  style?: string;
  outline?: number;
  numId?: number;
  ilvl?: number;
  /** Its paragraph mark is hidden, deleted under revision or a section break: Word may not count it in its list. */
  markHidden?: boolean;
  markDeleted?: boolean;
  section?: boolean;
}

interface Table {
  /** The cells of the current row, the paragraphs of the current cell and the columns it spans. */
  cells: string[];
  cell: string[];
  span: number;
  /** The current cell is covered by the one it is merged with. */
  merged: boolean;
  /** The current row is deleted under revision. */
  deleted: boolean;
}

/** A form field being read (`w:fldChar`): the checkbox or the drop-down its data describes. */
interface Field {
  checked?: boolean;
  unchecked?: boolean;
  entries: string[];
  selected?: number;
  /** Where its result starts in the paragraph. */
  at: number;
}

/** Reads the main document part of a verified DOCX archive into the canonical text. */
export function extractDocx(archive: ZipArchive): Extraction {
  const parts = wordParts(archive);
  const xml = parts && part(archive, parts.main);
  if (!parts || xml === undefined) throw new ExtractionError('docx_unreadable');
  const styles = new Styles(events(part(archive, parts.styles)));
  const numbering = new Numbering(events(parts.numbering === undefined ? undefined : part(archive, parts.numbering)));
  const builder = new TextBuilder();
  let number = 0;
  const emit = (text: string, kind: 'heading' | 'paragraph' | 'row', level?: number) => {
    if (builder.add(text, { kind, paragraph: number + 1, ...(level === undefined ? {} : { level }) })) number++;
  };

  // Open elements, innermost last, to know a property's owner and when an unseen part ends.
  const stack: { uri: string | null; local: string }[] = [];
  /** Whether the elements around the current one are these, from its parent outwards. */
  const inside = (...names: string[]) => names.every((name, i) => stack.at(-2 - i)?.local === name);
  let unseen = 0;
  const math = new MathReader();
  // Being read, innermost last: a text box holds paragraphs inside a run, a cell holds tables.
  const runs: RunProperties[] = [];
  const paragraphs: Paragraph[] = [];
  const tables: Table[] = [];
  const fields: Field[] = [];

  /** Adds text to the paragraph as its run shows it; `typed` text may be in a symbol font. */
  const append = (text: string, typed = false) => {
    const p = paragraphs.at(-1);
    if (!p || unseen > 0) return;
    const run = styles.run(p.style, runs.at(-1) ?? {});
    if (run.vanish) return;
    const shown = typed ? symbolText(text, run.ascii, run.other) : text;
    if (math.reading) math.text(shown);
    else {
      const raised = run.vertical === 'superscript';
      p.text.add((raised ? '' : beside(p.equation, shown)) + shown, raised);
      p.equation = '';
    }
  };

  /** The automatic number of a paragraph that ends, with its separation from the text. */
  const labelOf = (p: Paragraph, text: string): string => {
    if (unseen > 0) return '';
    const style = styles.numbering(p.style);
    const numId = p.numId ?? style.numId;
    if (numId === undefined || numId === 0) return '';
    const deleted = p.markDeleted === true || tables.some((t) => t.deleted);
    // Deleted whole, it is gone from the list; deleted in part, it joins the next paragraph.
    if (deleted && text.trim() === '') return '';
    const hidden = p.markHidden ?? styles.run(p.style, {}).vanish;
    // A text box is numbered apart from the text around it, in an order Mezq does not know.
    const boxed = paragraphs.length > 0;
    const covered = tables.some((t) => t.merged) || (p.section === true && text.trim() === '');
    const level = p.ilvl ?? (style.style === undefined ? undefined : numbering.levelOfStyle(numId, style.style)) ?? style.ilvl ?? 0;
    return numbering.next(numId, level, !deleted && !hidden && !boxed && !covered);
  };

  for (const event of events(xml)) {
    if (event.type === 'open') {
      stack.push({ uri: event.uri, local: event.local });
      const word = isWord(event);
      if ((word && UNSEEN.has(event.local)) || (event.uri === MC && event.local === 'Fallback')) unseen++;
      if (isMath(event)) {
        // Equations of one paragraph of them (`m:oMathPara`) are shown one under the other.
        if (event.local === 'oMath' && inside('oMathPara') && paragraphs.at(-1)?.text.length) append('\n');
        math.open(event.local, event.attributes.find((a) => a.local === 'val')?.value, unseen > 0);
        if (event.local === 'r') runs.push({});
      }
      if (!word) continue;
      const p = paragraphs.at(-1);
      const table = tables.at(-1);
      const field = fields.at(-1);
      switch (event.local) {
        case 'p':
          paragraphs.push({ text: new ExponentText(), equation: '' });
          break;
        case 'pStyle':
          if (p && inside('pPr', 'p')) p.style = wordAttr(event, 'val');
          break;
        case 'outlineLvl':
          if (p && inside('pPr', 'p')) p.outline = wordCount(event);
          break;
        case 'numId':
          if (p && inside('numPr', 'pPr', 'p')) p.numId = wordCount(event);
          break;
        case 'ilvl':
          if (p && inside('numPr', 'pPr', 'p')) p.ilvl = wordCount(event);
          break;
        case 'del':
        case 'moveFrom':
          if (p && inside('rPr', 'pPr', 'p')) p.markDeleted = true;
          else if (table && inside('trPr', 'tr')) table.deleted = true;
          else if (math.reading && stack.some((e) => e.local === 'ctrlPr' && isMath(e))) math.delete();
          break;
        case 'sectPr':
          if (p && inside('pPr', 'p')) p.section = true;
          break;
        case 'r':
          runs.push({});
          break;
        case 'tab':
        case 'ptab':
          if (inside('r')) append('\t');
          break;
        case 'br':
        case 'cr':
          if (inside('r')) append('\n');
          break;
        case 'noBreakHyphen':
          if (inside('r')) append('-');
          break;
        case 'sym':
          if (inside('r')) append(symbolOf(wordAttr(event, 'font'), wordAttr(event, 'char')));
          break;
        case 'fldChar': {
          const type = wordAttr(event, 'fldCharType');
          if (type === 'begin') fields.push({ entries: [], at: p?.text.length ?? 0 });
          else if (type === 'end') {
            // Word keeps a drop-down's choice only in its data; another producer may also write it as text.
            const ended = fields.pop();
            const choice = ended?.entries[ended.selected ?? 0];
            if (ended && choice !== undefined && (p?.text.length ?? 0) <= ended.at) append(choice);
          }
          break;
        }
        case 'checked':
          if (field && inside('checkBox', 'ffData')) field.checked = isOn(event);
          break;
        case 'default':
          if (field && inside('checkBox', 'ffData')) field.unchecked = !isOn(event);
          else if (field && inside('ddList', 'ffData')) field.selected ??= wordCount(event);
          break;
        case 'result':
          if (field && inside('ddList', 'ffData')) field.selected = wordCount(event);
          break;
        case 'listEntry':
          if (field && inside('ddList', 'ffData')) field.entries.push(wordAttr(event, 'val') ?? '');
          break;
        case 'tbl':
          tables.push({ cells: [], cell: [], span: 1, merged: false, deleted: false });
          break;
        case 'tc':
          if (table) {
            table.cell = [];
            table.span = 1;
            table.merged = false;
          }
          break;
        case 'gridSpan':
          if (table && inside('tcPr', 'tc')) table.span = Math.min(wordCount(event) ?? 1, MAX_COLUMNS);
          break;
        case 'vMerge':
        case 'hMerge':
          if (table && inside('tcPr', 'tc')) table.merged = wordAttr(event, 'val') !== 'restart';
          break;
        case 'gridBefore':
          if (table && inside('trPr', 'tr')) table.cells.push(...Array<string>(Math.min(wordCount(event) ?? 0, MAX_COLUMNS)).fill(''));
          break;
      }
      const run = runs.at(-1);
      if (run && inside('rPr', 'r')) takeRunProperty(run, event);
      // A paragraph mark's own vanish hides no text.
      else if (p && event.local === 'vanish' && inside('rPr', 'pPr', 'p')) p.markHidden = isOn(event);
    } else if (event.type === 'text') {
      const top = stack.at(-1);
      if (top?.local === 't' && (isWord(top) || isMath(top))) append(event.text, true);
    } else {
      const closed = stack.pop();
      if (!closed) continue;
      const word = isWord(closed);
      if ((word && UNSEEN.has(closed.local)) || (closed.uri === MC && closed.local === 'Fallback')) unseen--;
      if (closed.local === 'r' && (word || isMath(closed))) runs.pop();
      if (isMath(closed)) {
        const equation = math.close();
        const p = paragraphs.at(-1);
        if (equation && p) {
          append(beside(p.text.end, equation) + equation);
          p.equation = equation.slice(-2);
        }
      }
      if (!word) continue;
      if (closed.local === 'checkBox' && stack.at(-1)?.local === 'ffData') {
        const field = fields.at(-1);
        if (field) append((field.checked ?? field.unchecked === false) ? '☒' : '☐');
      } else if (closed.local === 'p') {
        const p = paragraphs.pop() as Paragraph;
        const text = p.text.toString();
        const label = labelOf(p, text);
        const shown = text.trim() === '' ? '' : label + text;
        const table = tables.at(-1);
        if (table) table.cell.push(shown);
        else {
          const level = (p.outline === undefined ? undefined : headingOf(p.outline)) ?? styles.heading(p.style);
          emit(shown, level === undefined ? 'paragraph' : 'heading', level);
        }
      } else if (closed.local === 'tc') {
        const table = tables.at(-1);
        // The columns a merged cell takes stay empty after it, so the next cells keep theirs.
        if (table) table.cells.push(table.cell.join(' ').replace(/\s+/g, ' ').trim(), ...Array<string>(Math.max(table.span - 1, 0)).fill(''));
      } else if (closed.local === 'tr') {
        const table = tables.at(-1);
        if (!table) continue;
        // Every cell keeps its place (an empty one between its separators); a row with nothing is left out.
        const row = table.cells.some((c) => c !== '') ? table.cells.join(' | ') : '';
        table.cells = [];
        table.deleted = false;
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
