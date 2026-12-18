import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';

/**
 * Replaces the terms an organization marks as sensitive with markers before a prompt leaves Mezq,
 * and puts them back in the answer (decision 0006, AI-D8, EVL-D7). Only generation is
 * pseudonymized: embeddings go in clear to the pinned provider (owner, 2026-12-18).
 */
export interface Pseudonymizer {
  forward(text: string): string;
  reverse(text: string): string;
  /**
   * `forward` over texts that follow one another in their source (consecutive chunks), so a term cut
   * by the boundary («Acme ⏎ Pharma») is still found: each part of it becomes the term's marker.
   * Without it, each text goes through `forward` alone.
   */
  forwardSequence?(texts: readonly string[]): string[];
}

export const identityPseudonymizer: Pseudonymizer = {
  forward: (text) => text,
  reverse: (text) => text,
};

/** `forwardSequence` when the pseudonymizer has it, `forward` text by text otherwise. */
export function forwardSequence(pseudonymizer: Pseudonymizer, texts: readonly string[]): string[] {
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

/** A pseudonymizer built from a term list, with what the snapshot records of it. */
export interface TermPseudonymizer extends Pseudonymizer {
  forwardSequence(texts: readonly string[]): string[];
  /** False for an empty list, which changes nothing. */
  readonly enabled: boolean;
  readonly termCount: number;
  /** SHA-256 of the canonical JSON of the terms in marker order. */
  readonly termsSha256: string;
  readonly schemeVersion: typeof PSEUDONYM_SCHEME_VERSION;
  /** How many markers `reverse` has met that this instance never emitted: left as they are. */
  unknownMarkers(): number;
}

export type PseudonymTermIssue = {
  index: number;
  code: 'too_short' | 'too_long' | 'untrimmed' | 'control' | 'marker' | 'duplicate' | 'too_many';
};

/** The literal text every marker starts with; in input text it is escaped, so it can never pass for one. */
const MARKER_PREFIX = '[[TERM-';
/** What `forward` writes for a literal `[[TERM-` of the input, and `reverse` writes back. */
const ESCAPED_PREFIX = '[[TERM-ESC-';
const MARKER_LIKE = /\[\[TERM-/i;
const WORD = /[\p{L}\p{N}\p{M}_]/u;
const fold = (term: string) => term.normalize('NFC').toLowerCase();

/**
 * What is wrong with a list, term by term: 3 to 200 characters (code points), no surrounding
 * spaces, no control characters, nothing like a marker, unique ignoring case, 500 at most. Empty when
 * the list is valid; the administration shows it (T23).
 */
export function validatePseudonymTerms(terms: readonly string[]): PseudonymTermIssue[] {
  const issues: PseudonymTermIssue[] = [];
  const seen = new Set<string>();
  terms.forEach((term, index) => {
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
 * The pseudonymizer of a valid term list (it throws on an invalid one). Terms are ordered longest
 * first (code points), then by their case-folded form, then as written; that order gives each its
 * marker, `[[TERM-001]]` for the first, and makes the longest match win where terms overlap («Acme
 * Pharma» before «Acme»). Matching ignores case.
 *
 * A literal `[[TERM-` in the input is escaped as `[[TERM-ESC-` in the same pass, so text that looks
 * like a marker can never be restored as a term; `reverse` writes it back. `reverse` restores only
 * the markers this instance emitted, as the list writes the term (case and inflections of the
 * original are lost, accepted); any other marker stays visible and is counted. An empty list is the
 * identity.
 */
export function createPseudonymizer(terms: readonly string[]): TermPseudonymizer {
  if (validatePseudonymTerms(terms).length > 0) throw new TypeError('invalid pseudonym terms');
  const ordered = terms
    .map((term) => term.normalize('NFC'))
    .sort((a, b) => [...b].length - [...a].length || compare(fold(a), fold(b)) || compare(a, b));
  let unknown = 0;
  const base = { termCount: ordered.length, termsSha256: sha256Hex(canonicalJson(ordered)), schemeVersion: PSEUDONYM_SCHEME_VERSION, unknownMarkers: () => unknown };
  if (ordered.length === 0) {
    return { ...base, enabled: false, forward: (text) => text, forwardSequence: (texts) => [...texts], reverse: (text) => text };
  }

  // Group 1 is a literal marker prefix; group i + 2 is term i. The prefix comes first, and no term
  // contains it, so a marker-looking text is always escaped, never searched for terms.
  const pattern = new RegExp([escape(MARKER_PREFIX), ...ordered.map(patternOf)].map((p) => `(${p})`).join('|'), 'giu');
  const markerOf = (index: number) => `[[TERM-${String(index + 1).padStart(3, '0')}]]`;
  const emitted = new Set<number>();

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
    for (const m of joined.matchAll(pattern)) {
      const begin = m.index;
      const end = begin + m[0].length;
      const termIndex = m.slice(2).findIndex((g) => g !== undefined);
      // The pattern ignores case; only the exact prefix is a marker's, so another case stays as written.
      const replacement = termIndex >= 0 ? markerOf(termIndex) : m[0] === MARKER_PREFIX ? ESCAPED_PREFIX : m[0];
      if (termIndex >= 0) emitted.add(termIndex);
      parts.forEach((part, i) => {
        const from = Math.max(begin - starts[i]!, 0);
        const to = Math.min(end - starts[i]!, part.length);
        if (from >= to) return;
        out[i] += part.slice(cursor[i], from) + replacement;
        cursor[i] = to;
      });
    }
    return parts.map((part, i) => out[i] + part.slice(cursor[i]));
  };

  return {
    ...base,
    enabled: true,
    forwardSequence,
    forward: (text) => forwardSequence([text])[0] as string,
    reverse: (text) =>
      text.replace(/\[\[TERM-(?:(\d{3})\]\]|ESC-)/g, (found, digits: string | undefined) => {
        if (digits === undefined) return MARKER_PREFIX;
        const index = Number(digits) - 1;
        const term = ordered[index];
        if (term === undefined || !emitted.has(index)) {
          unknown++;
          return found;
        }
        return term;
      }),
  };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);