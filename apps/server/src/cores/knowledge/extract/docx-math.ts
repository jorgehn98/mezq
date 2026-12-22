import { superscript } from './text.ts';
import { UNREADABLE } from './symbols.ts';

/**
 * Office Math (`m:oMath`) on one line (KNW-D2): fractions as `a/b`, powers as in the text (`10⁶`) or
 * `x^(n+1)`, subscripts in place, roots as `√x` and brackets as written, with parentheses where the
 * line would otherwise change what the formula says. Any other construction (sums, matrices, accents)
 * leaves U+FFFD in its place: something is there that Mezq does not read.
 */

const MATH = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/math', 'http://purl.oclc.org/ooxml/officeDocument/math']);
export const isMath = (event: { uri: string | null }) => event.uri !== null && MATH.has(event.uri);

/** Elements that only hold others, shown one after the other. */
const PLAIN = new Set(['oMath', 'r', 't', 'e', 'num', 'den', 'sup', 'sub', 'deg', 'fName', 'box']);

interface Node {
  local: string;
  text: string;
  /** The text of its parts, by name; several `e` in a bracket. */
  parts: { local: string; text: string }[];
  /** Its properties (`m:begChr`, `m:type`): `m:val` by name. */
  settings: Map<string, string>;
}

export class MathReader {
  readonly #open: Node[] = [];

  /** Whether an equation is being read. */
  get reading(): boolean {
    return this.#open.length > 0;
  }

  open(local: string, value: string | undefined): void {
    if (this.reading || local === 'oMath') {
      const parent = this.#open.at(-1);
      // A property (`m:dPr/m:begChr`) belongs to the construction that holds its group.
      if (parent?.local.endsWith('Pr') && value !== undefined) this.#open.at(-2)?.settings.set(local, value);
      this.#open.push({ local, text: '', parts: [], settings: new Map() });
    }
  }

  text(text: string): void {
    const node = this.#open.at(-1);
    if (node) node.text += text;
  }

  /** Closes the innermost element; the equation's line when it is the whole equation. */
  close(): string | undefined {
    const node = this.#open.pop();
    if (!node) return undefined;
    const parent = this.#open.at(-1);
    if (node.local.endsWith('Pr') || parent?.local.endsWith('Pr')) return undefined;
    const text = linear(node);
    if (!parent) return text;
    parent.text += text;
    parent.parts.push({ local: node.local, text });
    return undefined;
  }
}

/** A part as one term: in parentheses unless it is a number, a word or already in brackets. */
const term = (text: string) => (/^(?:[\p{L}\p{N}.,%°]+|\([^()]*\))$/u.test(text) ? text : text === '' ? UNREADABLE : `(${text})`);

function power(base: string, exponent: string): string {
  const raised = superscript('', exponent);
  return base + (raised !== exponent || exponent === '' ? raised : `^${term(exponent)}`);
}

function linear(node: Node): string {
  const part = (local: string) => node.parts.find((p) => p.local === local)?.text.trim() ?? '';
  switch (node.local) {
    case 'f':
      // A fraction without its bar is a binomial.
      return node.settings.get('type') === 'noBar' ? UNREADABLE : `${term(part('num'))}/${term(part('den'))}`;
    case 'sSup':
      return power(term(part('e')), part('sup'));
    case 'sSub':
      return part('e') + part('sub');
    case 'sSubSup':
      return power(part('e') + part('sub'), part('sup'));
    case 'rad': {
      const degree = superscript('', part('deg'));
      if (degree !== '' && degree === part('deg')) return UNREADABLE;
      return `${degree}√${term(part('e'))}`;
    }
    case 'd': {
      const between = node.settings.get('sepChr') ?? '|';
      const inner = node.parts.filter((p) => p.local === 'e').map((p) => p.text.trim());
      return (node.settings.get('begChr') ?? '(') + inner.join(between) + (node.settings.get('endChr') ?? ')');
    }
    case 'func':
      return `${part('fName')} ${part('e')}`;
    default:
      return PLAIN.has(node.local) ? node.text : UNREADABLE;
  }
}