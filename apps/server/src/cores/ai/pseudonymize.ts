import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';

/**
 * Replaces the terms an organization marks as sensitive with markers before a prompt leaves Mezq
 * (decision 0006, AI-D8, EVL-D7): what builds and checks what the model reads. A Restorer puts the
 * terms back in the answer. Only generation is pseudonymized: embeddings go in clear to the pinned
 * provider (owner, 2026-12-18).
 */
export interface Protector {
  forward(text: string): string;
  /**
   * `forward` over texts that follow one another in their source (consecutive chunks), so a term cut
   * by the boundary («Acme ⏎ Pharma») is still found: each part of it becomes the term's marker.
   * Without it, each text goes through `forward` alone.
   */
  forwardSequence?(texts: readonly string[]): string[];
}

/** Protects nothing: no term list. */
export const identityPseudonymizer: Protector = { forward: (text) => text };

/** `forwardSequence` when the pseudonymizer has it, `forward` text by text otherwise. */
export function forwardSequence(pseudonymizer: Protector, texts: readonly string[]): string[] {
  return pseudonymizer.forwardSequence ? pseudonymizer.forwardSequence(texts) : texts.map((t) => pseudonymizer.forward(t));
}

/** The version of the scheme below; an evaluation's snapshot records it with the list's hash and size, never the list. */
export const PSEUDONYM_SCHEME_VERSION = 'pseudonym-2' as const;
export const PSEUDONYM_LIMITS = { minLength: 3, maxLength: 200, maxTerms: 500 } as const;

/**
 * Typographic quotes and dashes and the ASCII form they count as. Citation verification normalizes
 * with this table (EVL-D5) and term matching treats each group as one character (EVL-D7), so
 * `O'Brien` is `O’Brien` for both. The dashes are all of Unicode's (\p{Pd}, a test compares them),
 * the minus sign and the hyphen bullet.
 */
export const TYPOGRAPHIC_EQUIVALENTS: Readonly<Record<string, string>> = {
  '“': '"',
  '”': '"',
  '«': '"',
  '»': '"',
  '„': '"',
  '‘': "'",
  '’': "'",
  '‛': "'",
  '´': "'",
  'ʼ': "'",
  '′': "'",
  '＇': "'",
  '`': "'",
  '–': '-',
  '—': '-',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '―': '-',
  '−': '-',
  '\u2043': '-',
  ...Object.fromEntries([...'\u058a\u05be\u1400\u1806\u2e17\u2e1a\u2e3a\u2e3b\u2e40\u2e5d\u301c\u3030\u30a0\ufe31\ufe32\ufe58\ufe63\uff0d\u{10d6e}\u{10ead}'].map((dash) => [dash, '-'])),
};

/**
 * Puts terms back in an answer. Built from the texts that were sent, never from what a
 * pseudonymizer happened to see: only a marker present in them is restored (EVL-D7).
 */
export interface Restorer {
  reverse(text: string): string;
  /** Markers `reverse` has met and left as they are: not among the texts sent, or not a marker's exact form. */
  unknownMarkers(): number;
  /** The terms (indices in marker order) this restorer gives back. */
  readonly restorable: ReadonlySet<number>;
}

/** A pseudonymizer built from a term list, with what the snapshot records of it. It holds no state. */
export interface TermPseudonymizer extends Protector {
  forward(text: string): string;
  forwardSequence(texts: readonly string[]): string[];
  /** The restorer of an answer to `sent`: the data texts that went to the model (context.ts, `sentTexts`). */
  restorer(sent: readonly string[]): Restorer;
  /** False for an empty list, which changes nothing. */
  readonly enabled: boolean;
  readonly termCount: number;
  /** SHA-256 of the canonical JSON of the terms in marker order. */
  readonly termsSha256: string;
  readonly schemeVersion: typeof PSEUDONYM_SCHEME_VERSION;
}

export type PseudonymTermIssue = {
  index: number;
  code: 'too_short' | 'too_long' | 'untrimmed' | 'control' | 'marker' | 'duplicate' | 'too_many';
};

/** What `forward` inserts after a literal marker prefix of the input, and `reverse` takes out. */
const ESCAPE = 'ESC-';
const MARKER = /\[\[TERM-(\d{3})\]\]/g;
/**
 * What a term's edge must not touch: a letter, a digit or a mark on one. `_` is none, so `QA_García`
 * names García (EVL-D7); nor is a note's mark («Acme¹», \p{No}) or the keycap of an emoji (\p{Me}).
 */
const WORD = /[\p{L}\p{Nd}\p{Nl}\p{Mn}\p{Mc}]/u;
/** Format characters: nobody sees them, so a term may not carry one. */
const FORMAT = /\p{Cf}/u;
/** What a match ignores: they and whatever else Unicode tells a renderer to ignore. One inside a name must not hide it. */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
/** What composes with the character before it: marks, and the vowels and finals of a Hangul syllable. */
const JOINS = /[\p{M}\u1160-\u11ff\ud7b0-\ud7ff]/u;
const fold = (term: string) => term.normalize('NFC').toLowerCase();

/**
 * What is wrong with a list, term by term: 3 to 200 characters (code points), no surrounding
 * spaces, no control or invisible format characters, nothing like a marker, unique ignoring case, 500 at most. Empty when
 * the list is valid; the administration shows it (T23). Each term is judged in NFC, the form
 * createPseudonymizer uses and setPseudonymTerms stores: «ÁB» written decomposed is two characters,
 * not three.
 */
export function validatePseudonymTerms(terms: readonly string[]): PseudonymTermIssue[] {
  const issues: PseudonymTermIssue[] = [];
  const seen = new Set<string>();
  terms.forEach((written, index) => {
    const term = written.isWellFormed() ? written.normalize('NFC') : written;
    const length = [...term].length;
    const visible = [...term].filter((c) => !INVISIBLE.test(c)).length;
    if (index >= PSEUDONYM_LIMITS.maxTerms) issues.push({ index, code: 'too_many' });
    if (visible < PSEUDONYM_LIMITS.minLength) issues.push({ index, code: 'too_short' });
    if (length > PSEUDONYM_LIMITS.maxLength) issues.push({ index, code: 'too_long' });
    if (term !== term.trim()) issues.push({ index, code: 'untrimmed' });
    if (/\p{Cc}/u.test(term) || FORMAT.test(term) || !term.isWellFormed()) issues.push({ index, code: 'control' });
    if (MARKER_LIKE.test(term)) issues.push({ index, code: 'marker' });
    const key = fold(term);
    if (seen.has(key)) issues.push({ index, code: 'duplicate' });
    seen.add(key);
  });
  return issues;
}

/** Every dash a marker can be written with, ASCII first, as a class. */
const DASHES = `[\\-${Object.keys(TYPOGRAPHIC_EQUIVALENTS).filter((c) => TYPOGRAPHIC_EQUIVALENTS[c] === '-').join('')}]`;
/**
 * Every form of a marker's prefix that citation verification takes for `[[TERM-`: any case, any
 * dash `normalize` unifies with `-` (a marker has no space for white space to vary). In input text
 * each one is escaped, so no text that compares as a marker is ever one.
 */
const MARKER_PREFIX_LIKE = `\\[\\[TERM${DASHES}`;
const MARKER_LIKE = new RegExp(MARKER_PREFIX_LIKE, 'iu');
const MARKER_PREFIX = '[[term-';

const SPACE = 0x20;
const SKIP = 0;
/** A unit that may compose with what comes before it: read on the slow path. */
const JOIN = 1;
/** One character without its case, as Unicode's simple folding does it (one character to one: `ß` is `ẞ`, never `SS`). */
function withoutCase(c: string): string {
  // Dotless i has no simple folding, though its uppercase is I.
  if (c === 'ı') return c;
  const upper = c.toUpperCase();
  const lower = (upper.length === c.length ? upper : c).toLowerCase();
  return lower.length === c.length ? lower : c;
}
/** One visible character that is no white space, as it is compared. */
const foldedCharacter = (c: string) => TYPOGRAPHIC_EQUIVALENTS[c] ?? withoutCase(c);
/** What each UTF-16 unit of the Basic Multilingual Plane is compared as: its unit, or SPACE, SKIP or JOIN. */
let foldedUnits: Uint16Array | undefined;
function unitTable(): Uint16Array {
  if (foldedUnits) return foldedUnits;
  const table = new Uint16Array(0x10000);
  for (let u = 0; u < table.length; u++) {
    const c = String.fromCharCode(u);
    if (u >= 0xd800 && u <= 0xdfff) table[u] = u;
    else if (INVISIBLE.test(c)) table[u] = SKIP;
    else if (JOINS.test(c)) table[u] = JOIN;
    else if (/\s/u.test(c)) table[u] = SPACE;
    else table[u] = foldedCharacter(c).charCodeAt(0);
  }
  return (foldedUnits = table);
}

/** A text as terms are matched on it, with where in the text each of its `length` units comes from (`to` excluded). */
interface Folded {
  units: Uint16Array;
  from: Int32Array;
  to: Int32Array;
  length: number;
}

/**
 * `text` (in NFC) without what a match ignores: case, the form of quotes and dashes, invisible
 * characters, and the length and kind of each run of white space (one space: a line break in a PDF
 * must not leak a name). A letter and its marks are composed after the invisible characters between
 * them are gone, since one there keeps NFC from doing it; every unit of such a group comes from all of it.
 */
function foldText(text: string): Folded {
  const table = unitTable();
  const units = new Uint16Array(text.length);
  const from = new Int32Array(text.length);
  const to = new Int32Array(text.length);
  let length = 0;
  // The last letter: where it starts, its visible characters so far and its units' place.
  let start = -1;
  let letter = '';
  let place = 0;
  const put = (folded: string, begin: number, end: number) => {
    for (let k = 0; k < folded.length; k++) {
      units[length] = folded.charCodeAt(k);
      from[length] = begin;
      to[length++] = end;
    }
  };
  for (let i = 0; i < text.length; ) {
    const u = text.charCodeAt(i);
    let folded = table[u] as number;
    let c = '';
    if (u >= 0xd800 && u <= 0xdbff) {
      c = String.fromCodePoint(text.codePointAt(i) as number);
      if (c.length === 2) folded = INVISIBLE.test(c) ? SKIP : JOINS.test(c) ? JOIN : u;
      else c = '';
    }
    let end = i + (c.length || 1);
    if (folded === SPACE) {
      if (length === 0 || units[length - 1] !== SPACE) put(' ', i, end);
      start = -1;
    } else if (folded === JOIN && start >= 0) {
      // All its marks at once: composing after each one would be quadratic in a long run of them.
      const marks = [c || text.charAt(i)];
      for (let j = end; j < text.length; ) {
        const next = String.fromCodePoint(text.codePointAt(j) as number);
        j += next.length;
        if (JOINS.test(next) && !INVISIBLE.test(next)) {
          marks.push(next);
          end = j;
        } else if (!INVISIBLE.test(next)) break;
      }
      length = place;
      put(Array.from((letter + marks.join('')).normalize('NFC'), foldedCharacter).join(''), start, end);
    } else if (folded !== SKIP) {
      start = i;
      place = length;
      if (c !== '' || folded === JOIN) {
        letter = c || text.charAt(i);
        put(foldedCharacter(letter), i, end);
      } else {
        letter = text.charAt(i);
        units[length] = folded;
        from[length] = i;
        to[length++] = end;
      }
    }
    i = end;
  }
  return { units, from, to, length };
}

/** An invisible character is never part of a word, though some are letters or marks for Unicode: an emoji's selector must not hide the name after it. */
const isWord = (c: string | undefined) => c !== undefined && WORD.test(c) && !INVISIBLE.test(c) && !(c in TYPOGRAPHIC_EQUIVALENTS);
/** The character that ends right before `offset`. */
const before = (text: string, offset: number) => {
  const c = text.charAt(offset - 1);
  return offset > 1 && /[\uDC00-\uDFFF]/.test(c) ? text.slice(offset - 2, offset) : c || undefined;
};
/** Whether a word ends right before `offset`: a mark counts as what it is written on. */
const wordBefore = (text: string, offset: number): boolean => {
  let c = before(text, offset);
  if (!isWord(c)) return false;
  for (let at = offset; c !== undefined && (JOINS.test(c) || INVISIBLE.test(c)); c = before(text, at)) at -= c.length;
  return isWord(c);
};
/** An emoji that starts with a digit: «1️⃣». */
const KEYCAP = /[0-9]\ufe0f?\u20e3/y;
/** Whether a word starts at `offset`. */
const wordAfter = (text: string, offset: number): boolean => {
  KEYCAP.lastIndex = offset;
  return isWord(after(text, offset)) && !KEYCAP.test(text);
};
const after = (text: string, offset: number) => (offset < text.length ? String.fromCodePoint(text.codePointAt(offset) as number) : undefined);

/** Where a term is in a text: offsets, end excluded, and the term's index. */
interface TermMatch {
  begin: number;
  end: number;
  index: number;
}
interface Matcher {
  /** Every place of every term, overlapping ones included, and every literal marker prefix (index -1), by where they begin. */
  matches(text: string): Generator<TermMatch>;
}

/**
 * Looks for all the terms in one pass over the folded text: the terms are kept by their first two
 * units, so the cost hardly depends on how many there are. One regular expression with every term as
 * an alternative costs more the longer the list, and finds only the first of two overlapping
 * terms. An edge of a term that is a letter, digit or mark must not touch another one, so
 * «Acme» leaves «Acmetech» alone.
 */
function matcherOf(terms: readonly string[]): Matcher {
  const bucketOf = (a: number, b: number) => (a * 31 + b) & 0xffff;
  const buckets: ({ index: number; units: Uint16Array; wordStart: boolean; wordEnd: boolean }[] | undefined)[] = [];
  const add = (index: number, term: string) => {
    const folded = foldText(term);
    const units = folded.units.slice(0, folded.length);
    // Only a list of earlier rules has a term of one visible character.
    if (units.length < 2) return;
    const visible = Array.from(term).filter((c) => !INVISIBLE.test(c)).join('');
    const entry = { index, units, wordStart: wordAfter(visible, 0), wordEnd: wordBefore(visible, visible.length) };
    (buckets[bucketOf(units[0] as number, units[1] as number)] ??= []).push(entry);
  };
  add(-1, MARKER_PREFIX);
  terms.forEach((term, index) => add(index, term));
  return {
    *matches(text) {
      const { units, from, to, length } = foldText(text);
      for (let i = 0; i + 1 < length; i++) {
        const bucket = buckets[bucketOf(units[i] as number, units[i + 1] as number)];
        if (!bucket) continue;
        for (const term of bucket) {
          const size = term.units.length;
          if (i + size > length) continue;
          let k = 0;
          while (k < size && units[i + k] === term.units[k]) k++;
          if (k < size) continue;
          // Not a piece of a letter with its marks.
          if ((i > 0 && from[i - 1] === from[i]) || (i + size < length && from[i + size] === from[i + size - 1])) continue;
          const begin = from[i] as number;
          const end = to[i + size - 1] as number;
          if (term.index < 0) {
            // With something invisible inside it is no marker, for verification either.
            if (!INVISIBLE.test(text.slice(begin, end))) yield { begin, end, index: -1 };
          } else if (!(term.wordStart && wordBefore(text, begin)) && !(term.wordEnd && wordAfter(text, end))) {
            yield { begin, end, index: term.index };
          }
        }
      }
    },
  };
}

/**
 * What `forward` replaces in a text, in order and without overlaps: where terms overlap, all that any
 * of them covers, named by the first in marker order (the longest); and each literal marker prefix
 * no term touches (index -1).
 */
function replacements(matcher: Matcher, text: string): TermMatch[] {
  const covered: TermMatch[] = [];
  const prefixes: TermMatch[] = [];
  for (const m of matcher.matches(text)) {
    if (m.index < 0) {
      prefixes.push(m);
      continue;
    }
    const last = covered.at(-1);
    if (last && m.begin < last.end) {
      last.end = Math.max(last.end, m.end);
      last.index = Math.min(last.index, m.index);
    } else {
      covered.push(m);
    }
  }
  if (prefixes.length === 0) return covered;
  let next = 0;
  const free = prefixes.filter((p) => {
    while (next < covered.length && (covered[next] as TermMatch).end <= p.begin) next++;
    const term = covered[next];
    return !term || term.begin >= p.end;
  });
  return [...covered, ...free].sort((a, b) => a.begin - b.begin);
}

/**
 * The index (0-based) of the first of `terms` that `text` names, as the pseudonymizer matches them
 * (any case, any run of white space, typographic equivalents, invisible characters, word boundaries),
 * or -1. It looks for the terms themselves: a term written inside a literal marker (`[[TERM-210]]`
 * for the term `TERM-210`) is found too. Text that must never carry a term, such as an audited
 * reason, is checked with it.
 */
export function firstTermIn(terms: readonly string[], text: string): number {
  let first = -1;
  for (const { index } of matcherOf(terms.map((term) => term.normalize('NFC'))).matches(text.normalize('NFC'))) {
    if (index >= 0 && (first < 0 || index < first)) first = index;
  }
  return first;
}

/** The terms in marker order: longest first (code points), then by their case-folded form, then as written. */
const inMarkerOrder = (terms: readonly string[]) =>
  terms.map((term) => term.normalize('NFC')).sort((a, b) => [...b].length - [...a].length || compare(fold(a), fold(b)) || compare(a, b));

/**
 * A list's fingerprint: SHA-256 of the canonical JSON of its terms in marker order, what a snapshot and
 * the audit event record. Never the terms. Of any stored list, also one that today's rules refuse, so
 * that it can be read and replaced (AI-D8); only createPseudonymizer asks for a valid one.
 */
export const pseudonymTermsSha256 = (terms: readonly string[]): string => sha256Hex(canonicalJson(inMarkerOrder(terms)));

/**
 * The pseudonymizer of a valid term list (it throws on an invalid one). Terms are ordered longest
 * first (code points), then by their case-folded form, then as written; that order gives each its
 * marker, `[[TERM-001]]` for the first. Matching ignores case. Where terms overlap, everything any of
 * them covers is replaced by the marker of the longest («Acme Pharma» before «Acme»; «Laboratorios
 * Pérez Hermanos S.A.» whole when «Laboratorios Pérez» and «Pérez Hermanos S.A.» are listed), so no
 * piece of a name is left in clear; the restored text then has that one term only.
 *
 * Every literal marker prefix in the input, in any form verification takes for one (`[[term-`,
 * `[[TERM‑`…), gets `ESC-` inserted after it in the same pass, keeping its own form; a restorer takes
 * it out, so the round trip is exact and no text of the input can be restored as a term. `forward`
 * and `forwardSequence` hold no state: what a restorer gives back depends only on the texts sent.
 * An empty list is the identity.
 */
export function createPseudonymizer(terms: readonly string[]): TermPseudonymizer {
  if (validatePseudonymTerms(terms).length > 0) throw new TypeError('invalid pseudonym terms');
  const ordered = inMarkerOrder(terms);
  const base = { termCount: ordered.length, termsSha256: pseudonymTermsSha256(terms), schemeVersion: PSEUDONYM_SCHEME_VERSION };
  if (ordered.length === 0) {
    return {
      ...base,
      enabled: false,
      forward: (text) => text,
      forwardSequence: (texts) => [...texts],
      restorer: () => ({ reverse: (text) => text, unknownMarkers: () => 0, restorable: new Set<number>() }),
    };
  }

  const matcher = matcherOf(ordered);
  const markerOf = (index: number) => `[[TERM-${String(index + 1).padStart(3, '0')}]]`;

  const forwardSequence = (texts: readonly string[]): string[] => {
    const parts = texts.map((t) => t.normalize('NFC'));
    // The parts joined by a line break, which a term's white space matches: a term cut by the
    // boundary is found, then each part keeps its own piece of it as the marker.
    const joined = parts.join('\n');
    const starts: number[] = [];
    let offset = 0;
    for (const p of parts) {
      starts.push(offset);
      offset += p.length + 1;
    }
    const out = parts.map(() => '');
    const cursor = parts.map(() => 0);
    // Replacements come in order and do not overlap: the first part one can touch only moves forward.
    let first = 0;
    for (const { begin, end, index } of replacements(matcher, joined)) {
      const replacement = index >= 0 ? markerOf(index) : joined.slice(begin, end) + ESCAPE;
      while (first < parts.length - 1 && (starts[first] as number) + (parts[first] as string).length <= begin) first++;
      for (let i = first; i < parts.length && (starts[i] as number) < end; i++) {
        const part = parts[i] as string;
        const from = Math.max(begin - (starts[i] as number), 0);
        const to = Math.min(end - (starts[i] as number), part.length);
        if (from >= to) continue;
        out[i] += part.slice(cursor[i], from) + replacement;
        cursor[i] = to;
      }
    }
    return parts.map((part, i) => out[i] + part.slice(cursor[i]));
  };

  // A marker in any form verification takes for one (any case, any dash), or an escaped prefix (any
  // form, then exactly ESC-). Only the exact form is restored; the others are counted.
  const answer = new RegExp(`${MARKER_PREFIX_LIKE}(\\d{3})\\]\\]|(${MARKER_PREFIX_LIKE})${ESCAPE}`, 'giu');
  const restorer = (sent: readonly string[]): Restorer => {
    // Forward escapes every literal prefix, so an exact marker in a sent text is one forward wrote.
    const restorable = new Set<number>();
    for (const text of sent) {
      for (const m of text.matchAll(MARKER)) {
        const index = Number(m[1]) - 1;
        if (index >= 0 && index < ordered.length) restorable.add(index);
      }
    }
    let unknown = 0;
    return {
      restorable,
      unknownMarkers: () => unknown,
      reverse: (text) =>
        text.replace(answer, (found: string, digits: string | undefined, prefix: string | undefined) => {
          if (prefix !== undefined) return found.endsWith(ESCAPE) ? prefix : found;
          const index = Number(digits) - 1;
          if (!found.startsWith('[[TERM-') || !restorable.has(index)) {
            unknown++;
            return found;
          }
          return ordered[index] as string;
        }),
    };
  };

  return { ...base, enabled: true, forwardSequence, forward: (text) => forwardSequence([text])[0] as string, restorer };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);