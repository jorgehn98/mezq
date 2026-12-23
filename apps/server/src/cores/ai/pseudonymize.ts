import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { foldText, INVISIBLE, isBoundary } from './fold.ts';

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
/** Format characters: nobody sees them, so a term may not carry one. */
const FORMAT = /\p{Cf}/u;
/** A term's case, for telling two apart and for their order: the list's fingerprint depends on it, so it stays as it was. */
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
    // Nothing to look for in one that is all white space or marks for a match, such as `___`.
    if (visible < PSEUDONYM_LIMITS.minLength || foldText(term).length < 2) issues.push({ index, code: 'too_short' });
    if (length > PSEUDONYM_LIMITS.maxLength) issues.push({ index, code: 'too_long' });
    if (term !== term.trim()) issues.push({ index, code: 'untrimmed' });
    if (/\p{Cc}/u.test(term) || FORMAT.test(term) || !term.isWellFormed()) issues.push({ index, code: 'control' });
    if (!markerPrefixes.matches(term).next().done) issues.push({ index, code: 'marker' });
    const key = fold(term);
    if (seen.has(key)) issues.push({ index, code: 'duplicate' });
    seen.add(key);
  });
  return issues;
}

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
 * terms. A term is between two boundaries of the text (isBoundary), so «Acme» leaves «Acmetech» alone.
 */
function matcherOf(terms: readonly string[]): Matcher {
  const bucketOf = (a: number, b: number) => (a * 31 + b) & 0xffff;
  const buckets: ({ index: number; units: Uint16Array }[] | undefined)[] = [];
  const add = (index: number, term: string) => {
    const folded = foldText(term);
    const units = folded.units.slice(0, folded.length);
    // Only a list of earlier rules has a term this short.
    if (units.length < 2) return;
    (buckets[bucketOf(units[0] as number, units[1] as number)] ??= []).push({ index, units });
  };
  add(-1, '[[TERM-');
  terms.forEach((term, index) => add(index, term));
  return {
    *matches(text) {
      const folded = foldText(text);
      const { units, from, to, length } = folded;
      for (let i = 0; i + 1 < length; i++) {
        const bucket = buckets[bucketOf(units[i] as number, units[i + 1] as number)];
        if (!bucket) continue;
        for (const term of bucket) {
          const size = term.units.length;
          // The last unit first: terms that begin alike rarely end alike.
          if (i + size > length || units[i + size - 1] !== term.units[size - 1]) continue;
          let k = 0;
          while (k < size && units[i + k] === term.units[k]) k++;
          if (k < size) continue;
          if (term.index >= 0 && !(isBoundary(folded, i) && isBoundary(folded, i + size))) continue;
          yield { begin: from[i] as number, end: to[i + size - 1] as number, index: term.index };
        }
      }
    },
  };
}

/**
 * Only the literal marker prefixes: every form of `[[TERM-` that folds to it, which takes in all that
 * citation verification takes for one. In input text each one is escaped, so no text that compares as
 * a marker is ever one.
 */
const markerPrefixes = matcherOf([]);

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
 * (fold.ts), or -1. It looks for the terms themselves: a term written inside a literal marker (`[[TERM-210]]`
 * for the term `TERM-210`) is found too. Text that must never carry a term, such as an audited
 * reason, is checked with it.
 */
export function firstTermIn(terms: readonly string[], text: string): number {
  let first = -1;
  for (const { index } of matcherOf(terms).matches(text)) {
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
 * marker, `[[TERM-001]]` for the first. Terms are matched as fold.ts compares them. Where terms overlap, everything any of
 * them covers is replaced by the marker of the longest («Acme Pharma» before «Acme»; «Laboratorios
 * Pérez Hermanos S.A.» whole when «Laboratorios Pérez» and «Pérez Hermanos S.A.» are listed), so no
 * piece of a name is left in clear; the restored text then has that one term only.
 *
 * Every literal marker prefix in the input, in any form verification takes for one (`[[term-`,
 * `[[TERM‑`, `［［TERM-`…), gets `ESC-` inserted after it in the same pass, keeping its own form; a restorer takes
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
    // The parts joined by a line break, which a term's white space matches: a term cut by the
    // boundary is found, then each part keeps its own piece of it as the marker.
    const joined = texts.join('\n');
    const starts: number[] = [];
    let offset = 0;
    for (const p of texts) {
      starts.push(offset);
      offset += p.length + 1;
    }
    const out = texts.map(() => '');
    const cursor = texts.map(() => 0);
    // Replacements come in order and do not overlap: the first part one can touch only moves forward.
    let first = 0;
    for (const { begin, end, index } of replacements(matcher, joined)) {
      const replacement = index >= 0 ? markerOf(index) : joined.slice(begin, end) + ESCAPE;
      while (first < texts.length - 1 && (starts[first] as number) + (texts[first] as string).length <= begin) first++;
      // A literal prefix cut by a boundary is no marker in either text.
      if (index < 0 && end > (starts[first] as number) + (texts[first] as string).length) continue;
      for (let i = first; i < texts.length && (starts[i] as number) < end; i++) {
        const part = texts[i] as string;
        const from = Math.max(begin - (starts[i] as number), 0);
        const to = Math.min(end - (starts[i] as number), part.length);
        if (from >= to) continue;
        out[i] += part.slice(cursor[i], from) + replacement;
        cursor[i] = to;
      }
    }
    return texts.map((part, i) => out[i] + part.slice(cursor[i]));
  };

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
      // An escaped prefix, in any form, loses its ESC-. Of a marker, only the exact form is restored; the others are counted.
      reverse: (text) => {
        let out = '';
        let cursor = 0;
        for (const { begin, end } of markerPrefixes.matches(text)) {
          if (begin < cursor) continue;
          const digits = /^(\d{3})\]\]/.exec(text.slice(end, end + 5))?.[1];
          if (text.startsWith(ESCAPE, end)) {
            out += text.slice(cursor, end);
            cursor = end + ESCAPE.length;
          } else if (digits !== undefined) {
            const index = Number(digits) - 1;
            if (text.slice(begin, end) !== '[[TERM-' || !restorable.has(index)) {
              unknown++;
              continue;
            }
            out += text.slice(cursor, begin) + (ordered[index] as string);
            cursor = end + 5;
          }
        }
        return out + text.slice(cursor);
      },
    };
  };

  return { ...base, enabled: true, forwardSequence, forward: (text) => forwardSequence([text])[0] as string, restorer };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);