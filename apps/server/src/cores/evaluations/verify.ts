import type { Locale } from '@mezq/contracts';
import type { RuleId, RuleMessageKey, RuleResult } from '@mezq/contracts/cases';
import {
  OUTPUT_SECTIONS,
  SECTION_OF_OUTPUT,
  type EvaluationOutputV1,
  type FindingKind,
  type FindingOrigin,
  type FindingSection,
  type FindingSeverity,
  type OutputSection,
  type QuoteMatch,
  type RunCounts,
  type SectionView,
  type Support,
} from '@mezq/contracts/evaluations';
import { checkOutput } from './output.ts';

/**
 * A passage as verification reads it: its handle, its content as stored (in clear) and the text the
 * model received for it (`ContextPassage.sent`: pseudonymized, a term cut by the chunk boundary
 * masked too).
 */
export type CitablePassage = { handle: string; content: string; sent: string };

export type CitationCheck =
  | { verified: true; match: QuoteMatch | null; reason: null }
  | { verified: false; match: null; reason: 'unknown_ref' | 'too_short' | 'not_found' };

/** A finding ready to store: the model's claims after verification and the failed rules (EVL-D5). */
export type FindingDraft = {
  ordinal: number;
  origin: FindingOrigin;
  section: FindingSection;
  kind: FindingKind;
  severity: FindingSeverity;
  statement: string | null;
  messageKey: RuleMessageKey | null;
  params: Record<string, string | number> | null;
  support: Support;
  downgraded: boolean;
  ruleRef: { ruleId: RuleId; target: string | null } | null;
  aiGenerated: boolean;
  /** The claim's place among the model's claims (`c01`…, EVL-D5); null for a rule's finding. */
  claimId: string | null;
  citations: { ref: string; quote: string; verified: boolean; match: QuoteMatch | null }[];
};

export type Verification = {
  findings: FindingDraft[];
  /** Each section's status and value after abstention, in output order. */
  sections: SectionView[];
  counts: RunCounts;
};

export const QUOTE_MIN_CHARS = 20;
export const QUOTE_MIN_WORDS = 4;

/** A character with the combining marks that follow it: the unit NFC composes, so each maps back to its span. */
const CLUSTER = /\P{M}\p{M}*|\p{M}+/gsu;
/** The typographic forms that say the same as the plain one, and nothing else: a prime is a unit, not a quote. */
const EQUIVALENTS: readonly (readonly [RegExp, string])[] = [
  [/[‐‑‒–—―−]/g, '-'],
  [/[“”„‟«»]/g, '"'],
  [/[‘’‚‛‹›ʼ]/g, "'"],
];
const LIGATURE = /[ﬀ-ﬆ]/g;
const LINE_BREAK = /[\n\v\f\r\u2028\u2029]/;

/**
 * The form quotes and passages are compared in, with where each of its UTF-16 units comes from in
 * `text` (`from` and `to`, end excluded). A quote is literal (EVL-D5): letters keep their case and
 * their marks, and every other character is what it is. Only NFC, white space (any run is one space,
 * none at the ends) and the typographic forms of dashes, quotes and ligatures are made equal. A line
 * break between two figures is kept as one: «12» and «500 mg» on two lines are not 12 500 mg.
 */
function literal(text: string): { text: string; from: number[]; to: number[] } {
  let out = '';
  const from: number[] = [];
  const to: number[] = [];
  // Whether what was written last ends in a figure; never read back from `out`, which would copy it each time.
  let figure = false;
  const put = (written: string, start: number, end: number) => {
    out += written;
    figure = /\p{N}$/u.test(written);
    for (let i = 0; i < written.length; i++) {
      from.push(start);
      to.push(end);
    }
  };
  let space = null as { start: number; end: number; broken: boolean } | null;
  for (const m of text.matchAll(CLUSTER)) {
    const start = m.index;
    const end = start + m[0].length;
    if (/^\s+$/.test(m[0])) {
      space = { start: space?.start ?? start, end, broken: LINE_BREAK.test(m[0]) || space?.broken === true };
      continue;
    }
    if (space && out !== '') put(space.broken && figure && /^\p{N}/u.test(m[0]) ? '\n' : ' ', space.start, space.end);
    space = null;
    put(EQUIVALENTS.reduce((written, [forms, plain]) => written.replace(forms, plain), m[0].normalize('NFC')).replace(LIGATURE, (l) => l.normalize('NFKC')), start, end);
  }
  return { text: out, from, to };
}

export const normalize = (text: string): string => literal(text).text;

/** Words of a normalized text: the pieces between spaces with a letter or a digit, so «—» or «...» is none and a marker is one. */
const wordsOf = (text: string) => text.split(/\s/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** A marker of a protected term: one word, whatever it is made of. */
const MARKER = /\[\[TERM-\d{3}\]\]/g;
/**
 * What may be right before a quote and right after it, in normalized text: nothing, white space, a
 * bracket, a quotation mark (not an apostrophe, which has a letter on its other side) or the
 * punctuation of a sentence (not that of a figure or an acronym, which goes on). Anything else joined
 * to it is part of what it says: «non-», «can't», «mg/mL», «5%», «≤0,5».
 */
const BEFORE = /(?:^|[\s()[\]{}"¿¡…]|(?:^|[\s([{"])')$/u;
const AFTER = /^(?:$|[\s()[\]{}"]|'(?![\p{L}\p{N}])|[.,;:!?…](?![\p{L}\p{Nd}]))/u;
/** A division, joined or not: 25 mg / mL is no 25 mg. */
const DIVIDED = [/[/⁄∕] ?$/u, /^ ?[/⁄∕]/u] as const;
/**
 * What a figure at the start of a quote may not come after, joined or not: a sign, a comparison or a
 * range, another figure's decimals, a factor or a power, and its own thousands («1 250»).
 */
const FIGURE_AFTER: readonly RegExp[] = [/[-+±∓≤≥<>≲≳≮≯≈~] ?$/u, /\p{N}[.,] ?$/u, /(?:[×·⋅*^]|(?:^|[\s\p{N}])[xX]) ?$/u];
/** What may not come after a figure at the end of a quote, joined or not: a factor or a power, a tolerance or a range, a percentage or a degree. */
const FIGURE_BEFORE: readonly RegExp[] = [/^ ?(?:[×·⋅*^xX]|[-+±]) ?\p{N}/u, /^ ?[%‰°º℃℉]/u, /^\(\p{N}/u];
const THOUSANDS: readonly (readonly [RegExp, RegExp])[] = [
  [/(?<![\p{N}.,])\p{N}{1,3}(?: \p{N}{3})* $/u, /^\p{N}{3}(?!\p{N})/u],
  [/(?<![\p{N}.,])\p{N}{1,3}(?: \p{N}{3})*$/u, /^ \p{N}{3}(?!\p{N})/u],
];

/** Whether a quote that starts (or ends) at `at` cuts a word, a marker or a quantity of `text` (normalized). */
function cuts(text: string, at: number, starts: boolean): boolean {
  const left = text.slice(Math.max(at - 24, 0), at);
  const right = text.slice(at, at + 24);
  if (!(starts ? BEFORE.test(left) : AFTER.test(right))) return true;
  if (DIVIDED[0].test(left) || DIVIDED[1].test(right)) return true;
  for (const m of (left + right).matchAll(MARKER)) if (m.index < left.length && m.index + m[0].length > left.length) return true;
  if (THOUSANDS.some(([before, after]) => before.test(left) && after.test(right))) return true;
  return starts ? /^\p{N}/u.test(right) && FIGURE_AFTER.some((r) => r.test(left)) : /\p{N}$/u.test(left) && FIGURE_BEFORE.some((r) => r.test(right));
}

/**
 * The quote with its first letter in the other case, as a quote that starts mid sentence may write it.
 * Null when that letter is a symbol's: another capital follows in its word (`mPa`, `MPa`).
 */
function otherCase(quote: string): string | null {
  const m = /^([^\p{L}\p{N}]*)(\p{L})(?!\p{L}*\p{Lu})/u.exec(quote);
  if (!m) return null;
  const [lead, letter] = [m[1] as string, m[2] as string];
  const other = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase();
  return other === letter || other.length !== letter.length ? null : lead + other + quote.slice(lead.length + letter.length);
}

/**
 * Where a quote is in a text, both normalized: the first occurrence that cuts nothing at its ends, or
 * -1. Its first letter may be in the other case, but not after a figure, where it is a unit (5 M, 5 m).
 */
function placeOf(text: string, quote: string): number {
  const first = (written: string, unit: boolean): number => {
    for (let at = text.indexOf(written); at >= 0; at = text.indexOf(written, at + 1)) {
      if (!cuts(text, at, true) && !cuts(text, at + written.length, false) && !(unit && /\p{N}\s?$/u.test(text.slice(Math.max(at - 3, 0), at)))) return at;
    }
    return -1;
  };
  const at = first(quote, false);
  const other = at === 0 ? null : otherCase(quote);
  const otherAt = other === null ? -1 : first(other, true);
  return at < 0 || (otherAt >= 0 && otherAt < at) ? otherAt : at;
}

/**
 * Where a restored quote is in a passage's content as stored, compared as verification compares: the
 * first occurrence, as offsets in the raw content. Null when it is not there in clear, as when it
 * crosses a term masked at the chunk boundary, or one the passage writes in another form than the list.
 */
function locate(content: string, quote: string): QuoteMatch | null {
  const needle = normalize(quote);
  if (needle === '') return null;
  const map = literal(content);
  const start = placeOf(map.text, needle);
  if (start < 0) return null;
  return { start: map.from[start] as number, end: map.to[start + needle.length - 1] as number };
}

/**
 * Whether a citation holds (stage E4, «Salida estructurada y citas»): its handle is a passage of the
 * snapshot, the quote has at least 20 characters (code points) and 4 words, and it is literally in
 * that passage, no word or quantity cut at its ends. The comparison happens where the model read: the
 * quote as it wrote it, markers included, against the text the passage was sent as. Never the
 * restored quote: a name the model typed itself, or added beside a marker, would pass for the term.
 * `restored`, the quote with its terms back, is only looked for in the passage's clear content, for a
 * verified quote's `match` (`locate`).
 */
export function verifyCitation(passages: readonly CitablePassage[], ref: string, written: string, restored: string = written): CitationCheck {
  const passage = passages.find((p) => p.handle === ref);
  if (!passage) return { verified: false, match: null, reason: 'unknown_ref' };
  const needle = normalize(written);
  if ([...needle].length < QUOTE_MIN_CHARS || wordsOf(needle) < QUOTE_MIN_WORDS) return { verified: false, match: null, reason: 'too_short' };
  if (placeOf(normalize(passage.sent), needle) < 0) return { verified: false, match: null, reason: 'not_found' };
  return { verified: true, match: locate(passage.content, restored), reason: null };
}

/**
 * The section a rule's finding belongs to: contradictions and missing evidence by their type, gaps
 * by what the rule looks at (EVL-D5). Stored findings are compared with it on every read of a QA
 * review (integrity.ts): moving a rule needs the earlier map kept for the rulesets that used it.
 */
export const RULE_SECTION: Record<RuleId, FindingSection> = {
  required_fields: 'missing_evidence',
  deviation_report: 'missing_evidence',
  documents_ready: 'missing_evidence',
  date_order: 'contradictions',
  date_range: 'contradictions',
  capa_action_complete: 'capa',
  capa_effectiveness: 'effectiveness',
  capa_present: 'capa',
  human_root_cause: 'root_cause',
  classification_justified: 'classification',
  minor_with_impact: 'contradictions',
  market_action: 'impact',
  investigation_present: 'missing_evidence',
  investigation_duration: 'root_cause',
  latest_versions: 'missing_evidence',
};

/** The value each section carries besides its claims. */
const VALUE_OF: Partial<Record<OutputSection, string>> = { classification: 'proposed', rootCause: 'strength', capa: 'adequacy', recommendation: 'proposal' };

/** A section of the answer after abstention, by how many of its claims stand on a verified citation. */
export function sectionAfter(output: Pick<EvaluationOutputV1, 'sections'>, key: OutputSection, supported: number): SectionView {
  const section = output.sections[key];
  const declared = 'status' in section ? section.status : null;
  const status = declared === 'assessed' && supported === 0 ? 'insufficient_evidence' : declared;
  const field = VALUE_OF[key];
  const value = field === undefined ? null : ((section as Record<string, unknown>)[field] as string | null);
  return { section: SECTION_OF_OUTPUT[key], status, value: status === 'assessed' ? value : null };
}

/**
 * Verifies every citation of a validated answer and applies abstention (stage E4): a claim without a
 * verified citation stays, downgraded to `insufficient_evidence`; an `assessed` section without a
 * supported claim becomes `insufficient_evidence`; and a section's value is null unless the section
 * stays `assessed` with a supported claim. Nothing is dropped. The failed rules come first, as
 * findings of origin `rule` that never went through the model. Claims are numbered again in output
 * order (`c01`…): the model's ids may repeat and nothing refers to them. What is stored is `output`, with
 * the terms restored; `written`, the same answer as the model wrote it, is what the citations are
 * checked with. An answer in another language than the case's throws EvaluationOutputError (`language_mismatch`).
 */
export function applyVerification(
  { output, written }: { output: EvaluationOutputV1; written: EvaluationOutputV1 },
  passages: readonly CitablePassage[],
  ruleResults: readonly RuleResult[],
  language: Locale,
): Verification {
  checkOutput(output, language);
  const findings: FindingDraft[] = [];
  for (const r of ruleResults) {
    if (r.outcome !== 'failed') continue;
    findings.push({
      ordinal: findings.length + 1,
      origin: 'rule',
      section: RULE_SECTION[r.ruleId],
      kind: r.findingType,
      severity: r.severity,
      statement: null,
      messageKey: r.messageKey,
      params: r.params,
      support: 'supported',
      downgraded: false,
      ruleRef: { ruleId: r.ruleId, target: r.target },
      aiGenerated: false,
      claimId: null,
      citations: [],
    });
  }
  const ruleFindings = findings.length;

  const counts: RunCounts = { claims: 0, citations: 0, verifiedCitations: 0, downgradedClaims: 0, ruleFindings };
  const sections: SectionView[] = [];
  for (const key of OUTPUT_SECTIONS) {
    const section = output.sections[key];
    let supported = 0;
    for (const [i, claim] of section.claims.entries()) {
      const citations = claim.citations.map(({ ref, quote }, j) => {
        const asWritten = written.sections[key].claims[i]?.citations[j];
        if (!asWritten) throw new TypeError('the answer as written is not the same answer');
        const check = verifyCitation(passages, asWritten.ref, asWritten.quote, quote);
        return { ref, quote, verified: check.verified, match: check.match };
      });
      const verified = citations.filter((c) => c.verified).length;
      counts.claims++;
      counts.citations += citations.length;
      counts.verifiedCitations += verified;
      if (verified > 0) supported++;
      else counts.downgradedClaims++;
      findings.push({
        ordinal: findings.length + 1,
        origin: 'model',
        section: SECTION_OF_OUTPUT[key],
        kind: claim.kind,
        severity: claim.severity,
        statement: claim.statement,
        messageKey: null,
        params: null,
        support: verified > 0 ? 'supported' : 'insufficient_evidence',
        downgraded: verified === 0,
        ruleRef: claim.ruleRef === null ? null : { ruleId: claim.ruleRef, target: null },
        aiGenerated: true,
        claimId: `c${String(counts.claims).padStart(2, '0')}`,
        citations,
      });
    }
    sections.push(sectionAfter(output, key, supported));
  }
  return { findings, sections, counts };
}

/**
 * Whether the model's proposal contradicts what the same evaluation shows: complete for the QA
 * decision, while a finding of high severity stands, a failed rule's or a supported claim's. The value
 * is never changed: whoever reviews sees both and decides (EVL-D5).
 */
export function recommendationConflict(sections: readonly SectionView[], findings: readonly Pick<FindingDraft, 'severity' | 'support'>[]): boolean {
  return (
    sections.some((s) => s.section === 'recommendation' && s.value === 'complete_for_qa_decision') &&
    findings.some((f) => f.severity === 'high' && f.support === 'supported')
  );
}
