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
export const PSEUDONYM_SCHEME_VERSION = 'pseudonym-1' as const;
export const PSEUDONYM_LIMITS = { minLength: 3, maxLength: 200, maxTerms: 500 } as const;

/**
 * Typographic quotes and dashes and the ASCII form they count as. Citation verification normalizes
 * with this table (EVL-D5) and term matching treats each group as one character (EVL-D7), so
 * `O'Brien` is `O’Brien` for both.
 */
export const TYPOGRAPHIC_EQUIVALENTS: Readonly<Record<string, string>> = {
  '“': '"',
  '”': '"',
  '«': '"',
  '»': '"',
  '„': '"',
  '‘': "'",
  '’': "'",
  '–': '-',
  '—': '-',
  '‑': '-',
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
const WORD = /[\p{L}\p{N}\p{M}_]/u;
const fold = (term: string) => term.normalize('NFC').toLowerCase();

/**
 * What is wrong with a list, term by term: 3 to 200 characters (code points), no surrounding
 * spaces, no control characters, nothing like a marker, unique ignoring case, 500 at most. Empty when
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
    if (index >= PSEUDONYM_LIMITS.maxTerms) issues.push({ index, code: 'too_many' });
    if (length < PSEUDONYM_LIMITS.minLength) issues.push({ index, code: 'too_short' });
    if (length > PSEUDONYM_LIMITS.maxLength) issues.push({ index, code: 'too_long' });
    if (term !== term.trim()) issues.push({ index, code: 'untrimmed' });
    if (/\p{Cc}/u.test(term) || !term.isWellFormed()) issues.push({ index, code: 'control' });
    if (MARKER_LIKE.test(term)) issues.push({ index, code: 'marker' });
    const key = fold(term);
    if (seen.has(key)) issues.push({ index, code: 'duplicate' });
    seen.add(key);
  });
  return issues;
}

// The syntax characters of RegExp (ECMA-262 SyntaxCharacter): the only ones `u` mode lets you escape outside a class.
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);

/** Every character a typographic one counts as, the ASCII form first: `'` → `['‘’]`. */
const EQUIVALENT_CLASSES = new Map<string, string>();
for (const ascii of new Set(Object.values(TYPOGRAPHIC_EQUIVALENTS))) {
  const members = [ascii, ...Object.keys(TYPOGRAPHIC_EQUIVALENTS).filter((c) => TYPOGRAPHIC_EQUIVALENTS[c] === ascii)];
  const pattern = `[${members.map((c) => (c === '-' ? '\\-' : c)).join('')}]`;
  for (const c of members) EQUIVALENT_CLASSES.set(c, pattern);
}

const DASHES = EQUIVALENT_CLASSES.get('-') as string;
/**
 * Every form of a marker's prefix that citation verification takes for `[[TERM-`: any case, any
 * dash `normalize` unifies with `-` (a marker has no space for white space to vary). In input text
 * each one is escaped, so no text that compares as a marker is ever one.
 */
const MARKER_PREFIX_LIKE = `\\[\\[TERM${DASHES}`;
const MARKER_LIKE = new RegExp(MARKER_PREFIX_LIKE, 'iu');

/**
 * A term as a pattern: any run of white space inside it matches any other (a line break in a PDF
 * must not leak a name), a typographic quote or dash matches its equivalents, and an edge that is a
 * letter or digit must not touch another one, so «Acme» leaves «Acmetech» alone.
 */
function patternOf(term: string): string {
  const body = term
    .split(/\s+/u)
    .map((word) => Array.from(word, (c) => EQUIVALENT_CLASSES.get(c) ?? escape(c)).join(''))
    .join('\\s+');
  const chars = [...term];
  const first = chars[0] ?? '';
  const last = chars.at(-1) ?? '';
  return `${WORD.test(first) ? '(?<![\\p{L}\\p{N}\\p{M}_])' : ''}${body}${WORD.test(last) ? '(?![\\p{L}\\p{N}\\p{M}_])' : ''}`;
}

/**
 * The index (0-based) of the first of `terms` that `text` names, as the pseudonymizer matches them
 * (any case, any run of white space, typographic equivalents, word boundaries), or -1. It looks for
 * the terms themselves, with no marker escaping in between: a term written inside a literal marker
 * (`[[TERM-210]]` for the term `TERM-210`) is found too. Text that must never carry a term, such
 * as an audited reason, is checked with it.
 */
export function firstTermIn(terms: readonly string[], text: string): number {
  const normalized = text.normalize('NFC');
  return terms.findIndex((term) => new RegExp(patternOf(term.normalize('NFC')), 'iu').test(normalized));
}

/**
 * The pseudonymizer of a valid term list (it throws on an invalid one). Terms are ordered longest
 * first (code points), then by their case-folded form, then as written; that order gives each its
 * marker, `[[TERM-001]]` for the first, and makes the longest match win where terms overlap («Acme
 * Pharma» before «Acme»). Matching ignores case.
 *
 * Every literal marker prefix in the input, in any form verification takes for one (`[[term-`,
 * `[[TERM‑`…), gets `ESC-` inserted after it in the same pass, keeping its own form; a restorer takes
 * it out, so the round trip is exact and no text of the input can be restored as a term. `forward`
 * and `forwardSequence` hold no state: what a restorer gives back depends only on the texts sent.
 * An empty list is the identity.
 */
export function createPseudonymizer(terms: readonly string[]): TermPseudonymizer {
  if (validatePseudonymTerms(terms).length > 0) throw new TypeError('invalid pseudonym terms');
  const ordered = terms
    .map((term) => term.normalize('NFC'))
    .sort((a, b) => [...b].length - [...a].length || compare(fold(a), fold(b)) || compare(a, b));
  const base = { termCount: ordered.length, termsSha256: sha256Hex(canonicalJson(ordered)), schemeVersion: PSEUDONYM_SCHEME_VERSION };
  if (ordered.length === 0) {
    return {
      ...base,
      enabled: false,
      forward: (text) => text,
      forwardSequence: (texts) => [...texts],
      restorer: () => ({ reverse: (text) => text, unknownMarkers: () => 0, restorable: new Set<number>() }),
    };
  }

  // Group 1 is a literal marker prefix; group i + 2 is term i. The prefix comes first, and no term
  // contains one, so a marker-looking text is always escaped, never searched for terms.
  const pattern = new RegExp([MARKER_PREFIX_LIKE, ...ordered.map(patternOf)].map((p) => `(${p})`).join('|'), 'giu');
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
    // Matches come in order and do not overlap: the first part a match can touch only moves forward.
    let first = 0;
    for (const m of joined.matchAll(pattern)) {
      const begin = m.index;
      const end = begin + m[0].length;
      const termIndex = m.slice(2).findIndex((g) => g !== undefined);
      const replacement = termIndex >= 0 ? markerOf(termIndex) : m[0] + ESCAPE;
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