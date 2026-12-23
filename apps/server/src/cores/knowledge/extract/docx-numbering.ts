import type { XmlEvent } from '../../../kernel/xml.ts';
import { isOn, wordAttr, wordCount, wordElements } from './docx-xml.ts';

/**
 * The automatic numbers of a DOCX's paragraphs (KNW-D2), counted as Word shows them from
 * `word/numbering.xml`. A wrong number in a citation is worse than none, so a label with a number that
 * is not certain is left out: a level that was skipped, until one above it goes on, and, after a
 * paragraph that may or may not count, its level and those below it, until one above goes on.
 */

interface Level {
  start: number;
  format: string;
  text: string;
  /** `w:lvlRestart`: 0 never restarts, n only after a level above the n-th; absent, after any above. */
  restart?: number;
  /** `w:isLgl`: every number in decimal. */
  legal: boolean;
  /** Nothing between the label and the text (`w:suff`); otherwise a tab or a space. */
  joined: boolean;
  hidden: boolean;
  /** The paragraph style that uses this level. */
  style?: string;
}

interface AbstractList {
  levels: Map<number, Level>;
  /** A list defined by a numbering style: `styleLink` on the definition, `numStyleLink` on those that use it. */
  styleLink?: string;
  numStyleLink?: string;
}

interface List {
  abstract?: number;
  starts: Map<number, number>;
  levels: Map<number, Level>;
}

/** Where a list goes: the last number of each level, undefined before its first and null when it is not certain. */
interface Count {
  numbers: (number | null | undefined)[];
  /** The level from which a paragraph that may not count left the list in doubt; LEVELS when none did. */
  doubt: number;
  /** The lists (`w:num`) of this definition already used, whose restarts are spent. */
  used: Set<number>;
}

const LEVELS = 9;

export class Numbering {
  readonly #abstracts = new Map<number, AbstractList>();
  readonly #lists = new Map<number, List>();
  readonly #counts = new Map<AbstractList, Count>();

  constructor(events: Iterable<XmlEvent>) {
    let abstract: AbstractList = { levels: new Map() };
    let list: List = { starts: new Map(), levels: new Map() };
    let level: Level = newLevel();
    let overridden = -1;
    for (const { event, path } of wordElements(events)) {
      const id = (name: string) => Number(wordAttr(event, name) ?? Number.NaN);
      if (path === 'numbering/abstractNum') this.#abstracts.set(id('abstractNumId'), (abstract = { levels: new Map() }));
      else if (path === 'numbering/abstractNum/styleLink') abstract.styleLink = wordAttr(event, 'val');
      else if (path === 'numbering/abstractNum/numStyleLink') abstract.numStyleLink = wordAttr(event, 'val');
      else if (path === 'numbering/abstractNum/lvl') abstract.levels.set(id('ilvl'), (level = newLevel()));
      else if (path === 'numbering/num') this.#lists.set(id('numId'), (list = { starts: new Map(), levels: new Map() }));
      else if (path === 'numbering/num/abstractNumId') list.abstract = wordCount(event);
      else if (path === 'numbering/num/lvlOverride') overridden = id('ilvl');
      else if (path === 'numbering/num/lvlOverride/startOverride') list.starts.set(overridden, wordCount(event) ?? 0);
      else if (path === 'numbering/num/lvlOverride/lvl') list.levels.set(overridden, (level = newLevel()));
      else if (path === `numbering/abstractNum/lvl/${event.local}` || path === `num/lvlOverride/lvl/${event.local}`) {
        const value = wordAttr(event, 'val');
        if (event.local === 'start') level.start = wordCount(event) ?? 0;
        else if (event.local === 'numFmt') level.format = value ?? 'decimal';
        else if (event.local === 'lvlText') level.text = value ?? '';
        else if (event.local === 'lvlRestart') level.restart = wordCount(event);
        else if (event.local === 'isLgl') level.legal = isOn(event);
        else if (event.local === 'suff') level.joined = value === 'nothing';
        else if (event.local === 'pStyle') level.style = value;
      } else if (path.endsWith('lvl/rPr/vanish')) level.hidden = isOn(event);
    }
  }

  #definition(list: List): AbstractList | undefined {
    const own = list.abstract === undefined ? undefined : this.#abstracts.get(list.abstract);
    if (own?.numStyleLink === undefined) return own;
    return [...this.#abstracts.values()].find((a) => a.styleLink === own.numStyleLink);
  }

  /** The level of list `numId` that a paragraph style uses, or undefined when none names it. */
  levelOfStyle(numId: number, style: string): number | undefined {
    const list = this.#lists.get(numId);
    const levels = list && this.#definition(list)?.levels;
    return levels && [...levels].find(([, level]) => level.style === style)?.[0];
  }

  /**
   * Counts a paragraph at a level of a list and gives its label with what separates it from the text,
   * or '' for none. `certain` is false when Word may not count the paragraph (a hidden one, one in a
   * merged cell, or one that a tracked deletion joins to the next).
   */
  next(numId: number, at: number, certain: boolean): string {
    const list = this.#lists.get(numId);
    const definition = list && this.#definition(list);
    if (!list || !definition || at >= LEVELS) return '';
    const levelOf = (n: number) => list.levels.get(n) ?? definition.levels.get(n);
    let count = this.#counts.get(definition);
    if (!count) this.#counts.set(definition, (count = { numbers: [], doubt: LEVELS, used: new Set() }));
    const { numbers, used } = count;
    const level = levelOf(at);
    const counts = certain && level !== undefined && FORMATS.has(level.format);
    if (!used.has(numId)) {
      used.add(numId);
      for (const n of list.starts.keys()) if (n <= count.doubt) numbers[n] = undefined;
      if (at === count.doubt && list.starts.has(at)) count.doubt = LEVELS;
    }
    if (at < count.doubt) count.doubt = LEVELS;
    // Word and others do not agree on the number of a level that is skipped, nor on the next one it gets.
    for (let n = 0; n < at; n++) if (numbers[n] === undefined) numbers[n] = null;
    const last = numbers[at];
    numbers[at] = last === null ? null : last === undefined ? (list.starts.get(at) ?? level?.start ?? 0) : last + 1;
    if (!counts) {
      count.doubt = Math.min(count.doubt, at);
      numbers.length = LEVELS;
      numbers.fill(null, at);
    }
    for (let n = at + 1; n < LEVELS && count.doubt === LEVELS; n++) {
      const restart = levelOf(n)?.restart;
      if (restart === undefined || at < restart) numbers[n] = undefined;
    }

    if (!counts || level.hidden || level.format === 'bullet') return '';
    let known = true;
    const label = level.text.replace(/%([1-9])/g, (_, digit: string) => {
      const number = numbers[Number(digit) - 1];
      const format = level.legal ? 'decimal' : levelOf(Number(digit) - 1)?.format;
      const shown = number === undefined || number === null || format === undefined ? undefined : formatNumber(number, format);
      if (shown === undefined) known = false;
      return shown ?? '';
    });
    if (!known || label.trim() === '' || /\p{Co}/u.test(label)) return '';
    return level.joined ? label : `${label} `;
  }
}

/** The formats counted here; what Word shows for another, or whether it counts, is not known. */
const FORMATS = new Set(['none', 'bullet', 'decimal', 'decimalZero', 'lowerLetter', 'upperLetter', 'lowerRoman', 'upperRoman']);

const newLevel = (): Level => ({ start: 0, format: 'decimal', text: '', legal: false, joined: false, hidden: false });

const ROMAN: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];

/** `n` in a `w:numFmt`, or undefined when the format is not one of these or its text is not certain. */
function formatNumber(n: number, format: string): string | undefined {
  switch (format) {
    case 'none':
      return '';
    case 'decimal':
      return String(n);
    case 'decimalZero':
      return String(n).padStart(2, '0');
    case 'lowerLetter':
    case 'upperLetter': {
      // After «n» Word counts «ñ» or «o» by the language of the paragraph.
      if (n < 1 || n > 14) return undefined;
      const letter = String.fromCharCode(0x60 + n);
      return format === 'upperLetter' ? letter.toUpperCase() : letter;
    }
    case 'lowerRoman':
    case 'upperRoman': {
      if (n < 1 || n > 3999) return undefined;
      let left = n;
      let roman = '';
      for (const [value, digits] of ROMAN) for (; left >= value; left -= value) roman += digits;
      return format === 'upperRoman' ? roman.toUpperCase() : roman;
    }
    default:
      return undefined;
  }
}