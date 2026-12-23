import type { Draft, Piece, Viewport } from './pdf-lines.ts';
import { UNREADABLE } from './symbols.ts';

/**
 * What someone filled in or wrote over a PDF page (KNW-D2): the value each form field and note shows,
 * and the label it goes with. Neither is ever a guess: a state or a value with two readings is
 * U+FFFD, and a value whose label is not certain gets a line of its own.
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

/** A field or a note where the page shows it; `text` is '' for an empty field, which still takes its label. */
interface Field {
  text: string;
  box: boolean;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Annotation flags of what is not shown on the screen: hidden, and no view. */
const NOT_SHOWN = 0x02 | 0x20;

const VALUE = /\/V(?![A-Za-z])/;
const VALUE_OR_STATE = /\/(?:V|AS)(?![A-Za-z])/;
/**
 * Whether a field's own object in the file sets one of `keys`. pdf.js gives a field nobody filled its
 * default value (/DV) as if it were its value; an object not found (compressed, or with the value in
 * its parent) tells nothing.
 */
function sets(bytes: Buffer, id: string | undefined, keys: RegExp): boolean {
  const reference = /^(\d+)R(\d*)$/.exec(id ?? '');
  if (!reference) return false;
  const head = `${reference[1] as string} ${reference[2] || '0'} obj`;
  const at = Math.max(bytes.lastIndexOf(`\n${head}`), bytes.lastIndexOf(`\r${head}`));
  const end = at < 0 ? -1 : bytes.indexOf('endobj', at);
  return end >= 0 && keys.test(bytes.toString('latin1', at, end));
}

/**
 * The state of each radio button of a document: ticked only when its group's value is its own and no
 * other button's. pdf.js does not tell which button the page draws as chosen (/AS), so a group
 * without a value, with one that no button or several have, or with only a default is undecided.
 */
function radioStates(annotations: readonly Annotation[]): Map<Annotation, string> {
  const states = new Map<Annotation, string>();
  for (const buttons of Map.groupBy(annotations.filter((a) => a.radioButton), (a) => a.fieldName ?? '').values()) {
    const values = buttons.map((button) => button.buttonValue);
    const chosen = buttons[0]?.fieldValue;
    const decided =
      values.every((value) => typeof value === 'string') &&
      new Set(values).size === values.length &&
      buttons.every((button) => button.fieldValue === chosen) &&
      (chosen === 'Off' || (values.includes(chosen as string) && chosen !== buttons[0]?.defaultFieldValue));
    for (const button of buttons) states.set(button, !decided ? UNREADABLE : button.buttonValue === chosen ? '☒' : '☐');
  }
  return states;
}

const stringOf = (value: unknown) => (typeof value === 'string' ? value : '');

/** What a field shows, '' when it is empty; undefined for what is not document text or is a password. */
function shownText(annotation: Annotation, bytes: Buffer): string | undefined {
  const { subtype, fieldType, fieldValue, defaultFieldValue } = annotation;
  const drawn = annotation.textContent?.join('\n').trim() ?? '';
  if (subtype === 'FreeText') return drawn || stringOf(annotation.contentsObj?.str);
  if (subtype !== 'Widget' || annotation.password) return undefined;
  if (annotation.checkBox) {
    if (fieldValue === null || fieldValue === 'Off' || fieldValue !== annotation.exportValue) return '☐';
    return fieldValue !== defaultFieldValue || sets(bytes, annotation.id, VALUE_OR_STATE) ? '☒' : UNREADABLE;
  }
  if (fieldType !== 'Tx' && fieldType !== 'Ch') return undefined;
  const values: unknown[] = Array.isArray(fieldValue) ? fieldValue : [fieldValue];
  let value = values
    .map((chosen) => {
      const shown = new Set(annotation.options?.filter((o) => o.exportValue === chosen).map((o) => stringOf(o.displayValue)));
      return shown.size > 1 ? UNREADABLE : ([...shown][0] ?? stringOf(chosen));
    })
    .filter((v) => v !== '')
    .join(', ');
  const typed = values.length !== 1 || values[0] !== defaultFieldValue || sets(bytes, annotation.id, VALUE);
  if (!typed) value = annotation.hasAppearance && value !== '' ? UNREADABLE : '';
  if (drawn === '') return value;
  // The appearance may only space the value out, as in a box for each letter; if not, it is what is shown.
  const bare = (text: string) => text.replace(/\s+/g, '');
  return bare(value) === bare(drawn) ? value : drawn;
}

/** The fields and notes each page shows, from top to bottom, for the annotations of every page. */
export function fieldsOf(pages: readonly { annotations: readonly Annotation[]; viewport: Viewport }[], bytes: Buffer, isVisible: (layer: unknown) => boolean): Field[][] {
  const radios = radioStates(pages.flatMap((page) => page.annotations));
  return pages.map(({ annotations, viewport }) => {
    const fields: Field[] = [];
    for (const annotation of annotations) {
      if (annotation.hidden || ((annotation.annotationFlags ?? 0) & NOT_SHOWN) !== 0 || (annotation.oc && !isVisible(annotation.oc))) continue;
      const shown = radios.get(annotation) ?? shownText(annotation, bytes);
      if (shown === undefined) continue;
      const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = annotation.rect ?? [];
      const [ax = 0, ay = 0] = viewport.convertToViewportPoint(x1, y1);
      const [bx = 0, by = 0] = viewport.convertToViewportPoint(x2, y2);
      const place = { left: Math.min(ax, bx), right: Math.max(ax, bx), top: Math.min(ay, by), bottom: Math.max(ay, by) };
      const onPage = place.right > 0 && place.left < viewport.width && place.bottom > 0 && place.top < viewport.height;
      if (!onPage || place.right <= place.left || place.bottom <= place.top) continue;
      fields.push({ text: shown.replace(/\r\n?/g, '\n').trim(), box: annotation.checkBox === true || annotation.radioButton === true, ...place });
    }
    return fields.sort((a, b) => a.top + a.bottom - (b.top + b.bottom) || a.left - b.left);
  });
}

/** Words of a line printed together: a label, a table's cell. */
interface Segment {
  line: Draft;
  pieces: Piece[];
  left: number;
  right: number;
}

/** The middle of a line's small letters: where the field beside it is level with it. */
const levelOf = (line: Draft) => line.y - line.height * 0.3;
const within = (value: number, from: number, to: number) => value >= from && value <= to;
const onRow = (field: Field, line: Draft) => within(levelOf(line), field.top, field.bottom) || Math.abs(levelOf(line) - (field.top + field.bottom) / 2) <= line.height / 2;
/** Whether two spans of the page's width share more than a touch. */
const overlaps = (a: { left: number; right: number }, b: { left: number; right: number }) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2;
/** How far into its label a field may start, as drawn by hand. */
const slack = (line: Draft) => 0.3 * line.height;

function segmentsOf(lines: readonly Draft[], fields: readonly Field[]): Segment[] {
  const segments: Segment[] = [];
  for (const line of lines) {
    const row = fields.filter((field) => onRow(field, line));
    let last: Segment | undefined;
    for (const piece of line.pieces) {
      if (piece.text.trim() === '') continue;
      const { x, right } = piece;
      const between = last && row.some((field) => within((field.left + field.right) / 2, last?.right ?? 0, x));
      if (last && x >= last.left && x - last.right <= 1.5 * line.height && !between) {
        last.pieces.push(piece);
        last.right = Math.max(last.right, right);
      } else {
        segments.push((last = { line, pieces: [piece], left: x, right }));
        if (row.length > 0) piece.first = true;
      }
    }
  }
  return segments;
}

/**
 * Puts each value with its label (KNW-D2): after the nearest one at its left on its row, or the one
 * right above it that no other field takes; a box, beside its option, on whichever side is nearer; a
 * value on printed blanks, after its own. The labels of one row go one under the other. When no label
 * is certain (another is as good, an empty field lies between, a tall field has several at its side),
 * the value is a line of its own; those lines are returned.
 */
export function placeFields(lines: Draft[], fields: readonly Field[]): ReadonlySet<Draft> {
  const own = new Set<Draft>();
  const segments = segmentsOf(lines, fields);
  const done = fillBlanks(segments, fields);
  const plans = fields.filter((field) => !done.has(field)).map((field) => ({ field, left: field.box ? undefined : labelAtLeft(field, segments, fields) }));
  const taken = new Set(plans.filter(({ left }) => left?.between.length === 0).map(({ left }) => left?.label));
  for (const { field, left } of plans) {
    if (field.text === '') continue;
    const piece: Piece = { text: field.text, x: field.left, right: field.right, raised: false, filled: true };
    if (field.box) {
      if (besideOption(field, piece, segments, fields)) continue;
    } else {
      const above = labelAbove(field, segments, fields);
      const free = above && !taken.has(above) ? above : undefined;
      const atLeft = left && !left.between.some((f) => f.text === '') ? left : undefined;
      // Two labels as good as each other are none.
      const doubt = free && atLeft && (!atLeft.near || field.bottom - field.top > 2.5 * atLeft.label.line.height);
      const label = doubt ? undefined : (atLeft?.label ?? free);
      if (label) {
        putAfter(label, piece);
        for (const s of segments) if (s.line === label.line && s.pieces[0]) s.pieces[0].first ??= true;
        continue;
      }
    }
    const draft: Draft = { pieces: [piece], y: field.bottom, height: Math.min(field.bottom - field.top, 12) };
    const before = lines.reduce<Draft | undefined>((low, line) => (line.y > field.bottom || (low && low.y > line.y) ? low : line), undefined);
    lines.splice(before ? lines.indexOf(before) + 1 : 0, 0, draft);
    own.add(draft);
  }
  return own;
}

/** The nearest label at the left of a field on its row, whether it is beside it, and the fields between them. */
function labelAtLeft(field: Field, segments: readonly Segment[], fields: readonly Field[]) {
  const row = segments.filter((s) => onRow(field, s.line));
  // Drawn over printed text, it is not known what it answers.
  if (row.some((s) => overlaps(s, field) && s.right > field.left + slack(s.line))) return undefined;
  const before = row.filter((s) => s.right <= field.left + slack(s.line));
  const label = before.reduce<Segment | undefined>((best, s) => (best && best.right >= s.right ? best : s), undefined);
  // Beside a tall field, labels on several rows are not its own.
  if (!label || before.some((s) => Math.abs(s.line.y - label.line.y) > 2)) return undefined;
  const between = fields.filter((f) => f !== field && !f.box && onRow(f, label.line) && f.left >= label.right - slack(label.line) && f.right <= field.left + slack(label.line));
  return { label, near: between.length === 0 && field.left - label.right <= 2 * label.line.height, between };
}

/** The one label right above a field and over it, with no other field between. */
function labelAbove(field: Field, segments: readonly Segment[], fields: readonly Field[]): Segment | undefined {
  const over = segments.filter((s) => overlaps(s, field) && within(field.top - s.line.y, -0.4 * s.line.height, 1.5 * s.line.height));
  const lowest = Math.max(...over.map((s) => s.line.y));
  const [label, other] = over.filter((s) => s.line.y >= lowest - 2);
  if (!label || other) return undefined;
  return fields.some((f) => f !== field && overlaps(f, field) && within((f.top + f.bottom) / 2, label.line.y, field.top)) ? undefined : label;
}

/** Puts a piece right after a label and the values that already follow it. */
function putAfter({ line, pieces }: Segment, piece: Piece): void {
  let at = line.pieces.indexOf(pieces.at(-1) as Piece) + 1;
  while (line.pieces[at]?.filled && !line.pieces[at]?.first) at++;
  line.pieces.splice(at, 0, piece);
}

/**
 * Puts a box beside its option on its row, before or after it as the page shows them: the text clearly
 * nearer, or, when both sides are as near, the one a row of box and option by turns leaves it.
 */
function besideOption(field: Field, piece: Piece, segments: readonly Segment[], fields: readonly Field[]): boolean {
  const distance = (s: Segment) => Math.max(0, s.left >= field.left ? s.left - field.right : field.left - s.right);
  const row = segments.filter((s) => onRow(field, s.line)).sort((a, b) => distance(a) - distance(b));
  if (row.some((s) => s.left < field.left && s.right > field.right)) return false;
  const next = row[1];
  const option = next && distance(next) < 1.5 * distance(row[0] as Segment) + 1 ? byTurns(field, row, fields) : row[0];
  if (!option) return false;
  if (option.left < field.left) {
    putAfter(option, piece);
    return true;
  }
  // It opens its option's line in its place; a second box before the option follows it.
  const first = option.pieces[0] as Piece;
  piece.first = first.first;
  first.first = false;
  option.line.pieces.splice(option.line.pieces.indexOf(first), 0, piece);
  return true;
}

/** The option of a box in a row that is box, option, box, option… to its end, or option, box…; undefined in any other. */
function byTurns(field: Field, row: readonly Segment[], fields: readonly Field[]): Segment | undefined {
  const boxes = fields.filter((f) => f.box && row.some((s) => onRow(f, s.line)));
  const order = [...boxes, ...row].sort((a, b) => a.left - b.left);
  const first = 'box' in (order[0] as Field | Segment) ? 0 : 1;
  if (boxes.length !== row.length || order.some((entry, i) => 'box' in entry !== (i % 2 === first))) return undefined;
  return order[order.indexOf(field) + (first === 0 ? 1 : -1)] as Segment | undefined;
}

/** Blanks printed to write on. */
const BLANKS = /_{2,}|\.{4,}|…+/g;

/**
 * Puts the values drawn over printed blanks (`Name: ____ Date: ____`) each after its own, when a text
 * has as many blanks as fields over it, empty ones included. Gives the fields it is done with.
 */
function fillBlanks(segments: readonly Segment[], fields: readonly Field[]): ReadonlySet<Field> {
  const done = new Set<Field>();
  for (const { line, pieces } of segments) {
    for (const printed of [...pieces]) {
      const blanks = [...printed.text.matchAll(BLANKS)];
      if (blanks.length === 0) continue;
      const over = fields.filter((f) => !f.box && onRow(f, line) && overlaps({ left: printed.x, right: printed.right }, f)).sort((a, b) => a.left - b.left);
      if (blanks.length !== over.length) continue;
      const filled: Piece[] = [];
      let from = 0;
      over.forEach((field, i) => {
        const blank = blanks[i] as RegExpExecArray;
        const to = blank.index + blank[0].length;
        filled.push({ ...printed, text: printed.text.slice(from, to), first: i === 0 ? printed.first : true });
        if (field.text !== '') filled.push({ text: field.text, x: field.left, right: field.right, raised: false, filled: true });
        from = to;
        done.add(field);
      });
      const rest = printed.text.slice(from);
      if (rest.trim() !== '') filled.push({ ...printed, text: rest, first: true });
      line.pieces.splice(line.pieces.indexOf(printed), 1, ...filled);
      pieces.splice(pieces.indexOf(printed), 1, ...filled);
    }
  }
  return done;
}