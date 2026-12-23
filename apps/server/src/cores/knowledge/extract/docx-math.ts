import { ExponentText } from './text.ts';
import { UNREADABLE } from './symbols.ts';

/**
 * Office Math (`m:oMath`) on one line (KNW-D2), only where the line says exactly what the formula
 * does: powers (`10⁶`, `(10²)³`, `x^(n+1)`), fractions and roots always in parentheses (`5 (1/2)`,
 * `√(8)`), letters with their index (`Cmax`), functions and brackets, each apart from the letters
 * and digits beside it. Anything else leaves U+FFFD in its place: something is there that Mezq does
 * not read. A construction deleted under revision leaves nothing.
 */

const MATH = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/math', 'http://purl.oclc.org/ooxml/officeDocument/math']);
export const isMath = (event: { uri: string | null }) => event.uri !== null && MATH.has(event.uri);

/**
 * What a part reads as: a `token` (one number or one word), something `closed` in its own brackets,
 * another construction (`open`), or any other `text`, whose end is not seen on the page.
 */
interface Part {
  text: string;
  kind: 'token' | 'closed' | 'open' | 'text';
}

interface Node {
  local: string;
  deleted: boolean;
  /** Its text so far, and what it is while a single thing makes it. */
  part: Part;
  children: { local: string; part: Part }[];
  /** Its properties (`m:begChr`, `m:type`): `m:val` by name. */
  settings: Map<string, string>;
}

const TOKEN = /^(?:\p{L}+|\d+(?:[.,]\d+)?)$/u;
const EMPTY: Part = { text: '', kind: 'text' };
const MARK: Part = { text: UNREADABLE, kind: 'open' };
/** Elements that only hold others, shown one after the other. */
const PLAIN = new Set(['oMath', 'r', 't', 'e', 'num', 'den', 'sup', 'sub', 'deg', 'fName', 'box']);

/** Two pieces side by side, apart when a reader could run them together (`5 (1/2)`, never `51/2`). */
export const beside = (before: string, after: string) => (/[\p{L}\p{N})\]\ufffd]$/u.test(before.slice(-2)) && /^[\p{L}\p{N}([√\ufffd]/u.test(after) ? ' ' : '');

export class MathReader {
  readonly #open: Node[] = [];

  /** Whether an equation is being read. */
  get reading(): boolean {
    return this.#open.length > 0;
  }

  open(local: string, value: string | undefined, deleted: boolean): void {
    if (!this.reading && local !== 'oMath') return;
    // A property (`m:dPr/m:begChr`) belongs to the construction that holds its group.
    if (this.#open.at(-1)?.local.endsWith('Pr') && value !== undefined) this.#open.at(-2)?.settings.set(local, value);
    this.#open.push({ local, deleted, part: EMPTY, children: [], settings: new Map() });
  }

  /** The construction whose properties are being read is deleted under revision. */
  delete(): void {
    const node = this.#open.findLast((n) => !n.local.endsWith('Pr'));
    if (node) node.deleted = true;
  }

  text(text: string): void {
    const node = this.#open.at(-1);
    if (node) node.part = { text: node.part.text + text, kind: 'text' };
  }

  /** Closes the innermost element; the equation's line when it is the whole equation. */
  close(): string | undefined {
    const node = this.#open.pop();
    if (!node) return undefined;
    const parent = this.#open.at(-1);
    if (node.local.endsWith('Pr') || parent?.local.endsWith('Pr')) return undefined;
    const part = node.deleted ? EMPTY : lineOf(node);
    if (!parent) return part.text;
    const last = parent.children.findLast((child) => child.part.text !== '')?.part;
    parent.children.push({ local: node.local, part });
    if (part.text === '') return undefined;
    // Text that goes on in another run is one text; a construction stands apart from its neighbours.
    if (!last) parent.part = part;
    else parent.part = { text: parent.part.text + (last.kind === 'text' && part.kind === 'text' ? '' : beside(parent.part.text, part.text)) + part.text, kind: 'text' };
    return undefined;
  }
}

/** A part as one term: a single token or something in brackets as it is, the rest in parentheses. */
const term = ({ text, kind }: Part) => (kind === 'token' || kind === 'closed' ? text : `(${text})`);

function lineOf(node: Node): Part {
  if (PLAIN.has(node.local)) {
    const text = node.part.text.trim();
    return node.part.kind === 'text' && node.local !== 'r' && node.local !== 't' ? { text, kind: TOKEN.test(text) ? 'token' : 'text' } : node.part;
  }
  const parts = node.children.map((child) => child.part);
  // Its text deleted, the construction is gone with it; only a part missing, it is not read.
  if (parts.length > 0 && parts.every((part) => part.text === '')) return EMPTY;
  const part = (local: string) => node.children.find((child) => child.local === local)?.part ?? EMPTY;
  const base = part('e');
  switch (node.local) {
    case 'f': {
      const [over, under] = [part('num'), part('den')];
      // Without its bar it is a binomial.
      if (over.text === '' || under.text === '' || !['bar', undefined].includes(node.settings.get('type'))) return MARK;
      return { text: `(${term(over)}/${term(under)})`, kind: 'closed' };
    }
    case 'sSup': {
      const exponent = part('sup');
      // `a+b` with an exponent shows it on the `b` alone, whatever the file groups.
      if (base.kind === 'text' || exponent.text === '') return MARK;
      const raised = new ExponentText();
      raised.add(exponent.text, true);
      const written = raised.toString();
      return { text: term(base) + (written === exponent.text ? `^${term(exponent)}` : written), kind: 'open' };
    }
    case 'sSub': {
      const index = part('sub');
      return /^\p{L}+$/u.test(base.text) && index.kind === 'token' ? { text: base.text + index.text, kind: 'open' } : MARK;
    }
    case 'rad':
      return part('deg').text !== '' || base.text === '' ? MARK : { text: `√${base.kind === 'closed' ? base.text : `(${base.text})`}`, kind: 'open' };
    case 'func':
      return part('fName').text === '' || base.text === '' ? MARK : { text: part('fName').text + (base.kind === 'closed' ? base.text : `(${base.text})`), kind: 'open' };
    case 'd': {
      const [begin, end] = [node.settings.get('begChr') ?? '(', node.settings.get('endChr') ?? ')'];
      if (parts.length !== 1 || base.text === '' || begin === '' || end === '') return MARK;
      return { text: begin + base.text + end, kind: 'closed' };
    }
    default:
      return MARK;
  }
}