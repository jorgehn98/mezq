import type { Line, Viewport } from './pdf-lines.ts';
import { UNREADABLE } from './symbols.ts';
import { clean } from './text.ts';

/**
 * What someone filled in or wrote over a PDF page (KNW-D2): each form field and note as a paragraph
 * of its own, with the name the file declares for it. The caption printed beside a field is related
 * to it only by its place, which Mezq does not read as a statement: value and caption stay apart. A
 * state or a value with two readings is U+FFFD.
 */

/** What Mezq reads of a pdf.js annotation. */
export interface Annotation {
  id?: string;
  subtype?: string;
  actions?: Record<string, unknown> | null;
  rect?: number[];
  annotationFlags?: number;
  hidden?: boolean;
  /** Its layer (optional content), when it has one. */
  oc?: unknown;
  hasAppearance?: boolean;
  fieldName?: string;
  /** The name a field declares for people (/TU). */
  alternativeText?: string;
  fieldType?: string | null;
  fieldValue?: unknown;
  defaultFieldValue?: unknown;
  password?: boolean;
  checkBox?: boolean;
  radioButton?: boolean;
  exportValue?: unknown;
  buttonValue?: unknown;
  options?: { exportValue: unknown; displayValue: unknown }[];
  /** The lines its appearance shows; pdf.js reads them for text fields and notes. */
  textContent?: string[];
  contentsObj?: { str?: string };
}

/** Annotation flags of what is not shown on the screen: hidden, and no view. */
const NOT_SHOWN = 0x02 | 0x20;

/** The state every checkbox and radio button has for «not ticked». */
const OFF = 'Off';

/** Longest dictionary of a field read. */
const MAX_DICTIONARY = 64 * 1024;
/** A comment, a delimiter, a hexadecimal string, the start of a literal one, a name, or a word (ISO 32000-1, 7.2). */
const TOKEN = /%[^\r\n]*|<<|>>|[[\]{}]|<[^>]*>|\(|\/([^\0\s()<>[\]{}/%]*)|[^\0\s()<>[\]{}/%]+/g;

/**
 * The keys of an annotation's own object in the file, each with its value when it is a name. pdf.js
 * tells neither the state a button is drawn in (/AS) nor whether a value is the field's (/V) or only
 * its default (/DV). Undefined for an object not found: compressed, or written inside another.
 */
function dictionaryOf(bytes: Buffer, id: string | undefined): Map<string, string | undefined> | undefined {
  const reference = /^(\d+)R(\d*)$/.exec(id ?? '');
  if (!reference) return undefined;
  const head = `${reference[1] as string} ${reference[2] || '0'} obj`;
  const at = Math.max(bytes.lastIndexOf(`\n${head}`), bytes.lastIndexOf(`\r${head}`));
  if (at < 0) return undefined;
  const source = bytes.toString('latin1', at + 1 + head.length, at + MAX_DICTIONARY);
  const keys = new Map<string, string | undefined>();
  let depth = 0;
  // The key whose value comes next.
  let key: string | undefined;
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(source); match; match = TOKEN.exec(source)) {
    const [token, name] = match;
    if (token.startsWith('%')) continue;
    if (token === '>>' && depth === 1) return keys;
    if (depth === 0 && token !== '<<') return undefined;
    if (depth === 1 && name !== undefined && key === undefined) {
      key = name.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      keys.set(key, undefined);
      continue;
    }
    if (depth === 1 && key !== undefined) {
      if (name !== undefined) keys.set(key, name);
      // A key without a value is no key.
      else if (token === 'null') keys.delete(key);
      key = undefined;
    }
    if (token === '<<' || token === '[') depth++;
    else if (token === '>>' || token === ']') depth--;
    else if (token === '(') {
      let open = 1;
      let end = TOKEN.lastIndex;
      for (; end < source.length && open > 0; end++) {
        if (source[end] === '\\') end++;
        else if (source[end] === '(') open++;
        else if (source[end] === ')') open--;
      }
      TOKEN.lastIndex = end;
    }
  }
  return undefined;
}

/**
 * The marks of the radio buttons of a document. A group is read only when all agree: its value is
 * that of one button, or no button's («Off»), and the button it names is the one drawn as ticked.
 * pdf.js gives the value translated by /Opt, which two buttons may share or which may read «Off».
 */
function radioMarks(annotations: readonly Annotation[], bytes: Buffer): Map<Annotation, string> {
  const marks = new Map<Annotation, string>();
  for (const buttons of Map.groupBy(annotations.filter((a) => a.radioButton), (a) => a.fieldName ?? '').values()) {
    const values = buttons.map((button) => button.buttonValue);
    const chosen = buttons[0]?.fieldValue;
    const agreed =
      typeof chosen === 'string' &&
      values.every((value) => typeof value === 'string' && value !== OFF) &&
      new Set(values).size === values.length &&
      (chosen === OFF || (values.includes(chosen) && chosen !== buttons[0]?.defaultFieldValue)) &&
      buttons.every((button) => {
        const ticked = button.buttonValue === chosen;
        const own = dictionaryOf(bytes, button.id);
        // The state not known, a ticked button at least draws one.
        return button.fieldValue === chosen && (own ? (own.get('AS') ?? OFF) !== OFF === ticked : !ticked || button.hasAppearance === true);
      });
    for (const button of buttons) marks.set(button, !agreed ? UNREADABLE : button.buttonValue === chosen ? '☒' : '☐');
  }
  return marks;
}

function checkboxMark({ id, fieldValue, exportValue, defaultFieldValue }: Annotation, bytes: Buffer): string {
  const own = dictionaryOf(bytes, id);
  const [value, state] = [own?.get('V'), own?.get('AS')];
  if (exportValue === OFF || (value !== undefined && state !== undefined && value !== state)) return UNREADABLE;
  if (typeof fieldValue !== 'string' || fieldValue === OFF || fieldValue !== exportValue) return '☐';
  return fieldValue !== defaultFieldValue || value !== undefined || state !== undefined ? '☒' : UNREADABLE;
}

const stringOf = (value: unknown) => (typeof value === 'string' ? value : '');

/** The value a text or choice field shows, '' when it is empty. */
function valueOf(annotation: Annotation, bytes: Buffer): string {
  const { fieldValue, defaultFieldValue, options } = annotation;
  const drawn = annotation.textContent?.join('\n').trim() ?? '';
  const values: unknown[] = Array.isArray(fieldValue) ? fieldValue : [fieldValue];
  let value = values
    .map((chosen) => {
      const shown = new Set(options?.filter((o) => o.exportValue === chosen).map((o) => stringOf(o.displayValue)));
      return shown.size > 1 ? UNREADABLE : ([...shown][0] ?? stringOf(chosen));
    })
    .filter((v) => v !== '')
    .join(', ');
  const typed = values.length !== 1 || values[0] !== defaultFieldValue || dictionaryOf(bytes, annotation.id)?.has('V') === true;
  if (!typed) value = annotation.hasAppearance && value !== '' ? UNREADABLE : '';
  if (drawn === '') return value;
  // The appearance may only space the value out, as in a box for each letter; if not, it is what is shown.
  const bare = (text: string) => text.replace(/\s+/g, '');
  return bare(value) === bare(drawn) ? value : drawn;
}

/** What a field or a note says as a paragraph, '' for nothing: an empty field, a password, a button, a signature, a comment. */
function paragraphOf(annotation: Annotation, marks: ReadonlyMap<Annotation, string>, bytes: Buffer): string {
  if (annotation.subtype === 'FreeText') return clean(annotation.textContent?.join('\n').trim() || stringOf(annotation.contentsObj?.str));
  if (annotation.subtype !== 'Widget' || annotation.password) return '';
  const name = clean(annotation.alternativeText ?? '').replace(/\s+/g, ' ').replace(/\s*:$/, '');
  const mark = marks.get(annotation) ?? (annotation.checkBox ? checkboxMark(annotation, bytes) : undefined);
  if (mark !== undefined) return clean(`${mark} ${name}`);
  if (annotation.fieldType !== 'Tx' && annotation.fieldType !== 'Ch') return '';
  const value = clean(valueOf(annotation, bytes).replace(/\r\n?/g, '\n'));
  return value === '' || name === '' ? value : `${name}: ${value}`;
}

/** The fields and notes each page shows, from top to bottom, for the annotations of every page. */
export function fieldsOf(pages: readonly { annotations: readonly Annotation[]; viewport: Viewport }[], bytes: Buffer, isVisible: (layer: unknown) => boolean): Line[][] {
  const marks = radioMarks(pages.flatMap((page) => page.annotations), bytes);
  return pages.map(({ annotations, viewport }) => {
    const fields: Line[] = [];
    for (const annotation of annotations) {
      if (annotation.hidden || ((annotation.annotationFlags ?? 0) & NOT_SHOWN) !== 0 || (annotation.oc && !isVisible(annotation.oc))) continue;
      const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = annotation.rect ?? [];
      const [ax = 0, ay = 0] = viewport.convertToViewportPoint(x1, y1);
      const [bx = 0, by = 0] = viewport.convertToViewportPoint(x2, y2);
      const [left, right, y, height] = [Math.min(ax, bx), Math.max(ax, bx), Math.max(ay, by), Math.abs(ay - by)];
      const shown = right > Math.max(left, 0) && left < viewport.width && height > 0 && y > 0 && y - height < viewport.height;
      const text = shown ? paragraphOf(annotation, marks, bytes) : '';
      if (text !== '') fields.push({ text, left, right, y, height, filled: true });
    }
    return fields.sort((a, b) => a.y - a.height / 2 - (b.y - b.height / 2) || a.left - b.left);
  });
}

/**
 * The lines of a page with its fields in reading order, which says nothing of what they answer: each
 * after the printed line of its row, or without one after the nearest line above it that it is under.
 * What decides is the section it falls in: a heading right above the field, in another column than the
 * text of its row, is its own; and where the page leaves doubt (that text above is no heading, or is
 * far, as a page's header), the last heading printed above the field, never an earlier one.
 */
export function withFields(lines: readonly Line[], fields: readonly Line[], isHeading: (line: Line) => boolean): Line[] {
  const after = new Map<number, Line[]>();
  for (const field of fields) {
    const top = field.y - field.height;
    let [row, above, any, heading] = [-1, -1, -1, -1];
    const at = (i: number) => lines[i] as Line;
    lines.forEach((line, i) => {
      // The middle of the small letters.
      const level = line.y - 0.3 * line.height;
      if (level > field.y) return;
      if (level >= top && line.left <= field.left && (row < 0 || line.left > at(row).left || (line.left === at(row).left && line.y >= at(row).y))) row = i;
      if (level < top && line.left < field.right && line.right > field.left && (above < 0 || line.y >= at(above).y)) above = i;
      if (any < 0 || line.y >= at(any).y) any = i;
      if (line.left < field.right && isHeading(line)) heading = i;
    });
    const close = above >= 0 && top - at(above).y <= 1.5 * at(above).height;
    let place = row;
    if (close && (row < 0 || (at(above).left >= at(row).right && (isHeading(at(above)) || (above >= heading && heading > row))))) place = above;
    else if (row < 0) place = Math.max(above < 0 ? any : above, heading);
    after.set(place, [...(after.get(place) ?? []), field]);
  }
  return [...(after.get(-1) ?? []), ...lines.flatMap((line, i) => [line, ...(after.get(i) ?? [])])];
}
