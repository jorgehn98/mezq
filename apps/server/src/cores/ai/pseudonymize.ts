import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';

/**
 * Replaces the terms an organization marks as sensitive with markers before a prompt leaves Mezq,
 * and puts them back in the answer (decision 0006, AI-D8). `complete()` applies `forward` to every
 * message and `reverse` to the answer. Only generation is pseudonymized: embeddings go in clear to
 * the pinned provider (owner, 2026-12-18).
 */
export interface Pseudonymizer {
  forward(text: string): string;
  reverse(text: string): string;
}

export const identityPseudonymizer: Pseudonymizer = {
  forward: (text) => text,
  reverse: (text) => text,
};

/** The version of the scheme below; an evaluation's snapshot records it with the list's hash and size, never the list. */
export const PSEUDONYM_SCHEME_VERSION = 'pseudonym-1' as const;
export const PSEUDONYM_LIMITS = { minLength: 3, maxLength: 200, maxTerms: 500 } as const;

/** A pseudonymizer built from a term list, with what the snapshot records of it. */
export interface TermPseudonymizer extends Pseudonymizer {
  /** False for an empty list, which changes nothing. */
  readonly enabled: boolean;
  readonly termCount: number;
  /** SHA-256 of the canonical JSON of the terms in marker order. */
  readonly termsSha256: string;
  readonly schemeVersion: typeof PSEUDONYM_SCHEME_VERSION;
  /** How many markers `reverse` has met that name no term: left as they are. */
  unknownMarkers(): number;
}

export type PseudonymTermIssue = {
  index: number;
  code: 'too_short' | 'too_long' | 'untrimmed' | 'control' | 'marker' | 'duplicate' | 'too_many';
};

const MARKER = /\[\[TERM-(\d{3})\]\]/g;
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

/**
 * A term as a pattern: any run of white space inside it matches any other (a line break in a PDF
 * must not leak a name), and an edge that is a letter or digit must not touch another one, so «Acme»
 * leaves «Acmetech» alone.
 */
function patternOf(term: string): string {
  const body = term.split(/\s+/u).map(escape).join('\\s+');
  const first = [...term][0] ?? '';
  const last = [...term].at(-1) ?? '';
  return `${WORD.test(first) ? '(?<![\\p{L}\\p{N}\\p{M}_])' : ''}${body}${WORD.test(last) ? '(?![\\p{L}\\p{N}\\p{M}_])' : ''}`;
}

/**
 * The pseudonymizer of a valid term list (it throws on an invalid one). Terms are ordered longest
 * first (code points), then by their case-folded form, then as written; that order gives each its
 * marker, `[[TERM-001]]` for the first, and makes the longest match win where terms overlap («Acme
 * Pharma» before «Acme»). Matching ignores case; `reverse` writes the term as the list has it, so
 * case and inflections of the original are lost (accepted). An empty list is the identity.
 */
export function createPseudonymizer(terms: readonly string[]): TermPseudonymizer {
  if (validatePseudonymTerms(terms).length > 0) throw new TypeError('invalid pseudonym terms');
  const ordered = terms
    .map((term) => term.normalize('NFC'))
    .sort((a, b) => [...b].length - [...a].length || compare(fold(a), fold(b)) || compare(a, b));
  let unknown = 0;
  const base = { termCount: ordered.length, termsSha256: sha256Hex(canonicalJson(ordered)), schemeVersion: PSEUDONYM_SCHEME_VERSION, unknownMarkers: () => unknown };
  if (ordered.length === 0) return { ...base, enabled: false, forward: (text) => text, reverse: (text) => text };

  const pattern = new RegExp(ordered.map((term) => `(${patternOf(term)})`).join('|'), 'giu');
  const markerOf = (index: number) => `[[TERM-${String(index + 1).padStart(3, '0')}]]`;
  return {
    ...base,
    enabled: true,
    forward: (text) =>
      text.normalize('NFC').replace(pattern, (...groups: unknown[]) => {
        // The first capturing group that matched is the term's index in the order.
        const index = groups.slice(1, ordered.length + 1).findIndex((g) => g !== undefined);
        return markerOf(index);
      }),
    reverse: (text) =>
      text.replace(MARKER, (marker, digits: string) => {
        const term = ordered[Number(digits) - 1];
        if (term === undefined) {
          unknown++;
          return marker;
        }
        return term;
      }),
  };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);