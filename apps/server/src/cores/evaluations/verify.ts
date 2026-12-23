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
import { TYPOGRAPHIC_EQUIVALENTS } from '../ai/index.ts';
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
const TYPOGRAPHIC = new RegExp(`[${Object.keys(TYPOGRAPHIC_EQUIVALENTS).join('')}]`, 'gu');

/**
 * The form quotes and passages are compared in, with where each of its UTF-16 units comes from in
 * `text` (`from` and `to`, end excluded): NFC (cluster by cluster), typographic quotes and
 * dashes as their ASCII forms (TYPOGRAPHIC_EQUIVALENTS, the table term matching uses too), every
 * run of white space as one space and none at the ends. Case is not touched here: it is ignored only
 * while comparing.
 */
function normalized(text: string): { text: string; from: number[]; to: number[] } {
  let out = '';
  const from: number[] = [];
  const to: number[] = [];
  let space: [number, number] | null = null;
  for (const m of text.matchAll(CLUSTER)) {
    const start = m.index;
    const end = start + m[0].length;
    const cluster = m[0].normalize('NFC').replace(TYPOGRAPHIC, (c) => TYPOGRAPHIC_EQUIVALENTS[c] ?? c);
    if (/^\s+$/.test(cluster)) {
      space = space ? [space[0], end] : [start, end];
      continue;
    }
    if (space && out.length > 0) {
      out += ' ';
      from.push(space[0]);
      to.push(space[1]);
    }
    space = null;
    for (let i = 0; i < cluster.length; i++) {
      from.push(start);
      to.push(end);
    }
    out += cluster;
  }
  return { text: out, from, to };
}

export const normalize = (text: string): string => normalized(text).text;

/** Lowercase that keeps every character's length, so an offset in the folded text is one in the original. */
const fold = (text: string) =>
  Array.from(text, (c) => {
    const lower = c.toLowerCase();
    return lower.length === c.length ? lower : c;
  }).join('');

/** Words of a normalized text: the pieces between spaces with a letter or a digit, so «—» or «...» is none and a marker is one. */
const wordsOf = (text: string) => text.split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

const WORD = /[\p{L}\p{N}\p{M}]/u;
/** A marker of a protected term, in folded text: one word, whatever it is made of. */
const MARKER = /\[\[term-\d{3}\]\]/g;
/**
 * What ends right before a place inside a figure, and what starts right after it. Between two digits, a
 * decimal point or comma, a colon, or the hyphen, slash or apostrophe of a range, a code, a date or
 * thousands; before a digit, its sign; around an exponent as extraction writes it («10⁻⁶», «10^2n»,
 * KNW-D2); and the space of a figure in groups of three («1 250»).
 */
const FIGURE_CUTS: readonly (readonly [RegExp, RegExp])[] = [
  [/\p{N}[.,:/'-]$/u, /^\p{N}/u],
  [/\p{N}$/u, /^[.,:/'-]\p{N}/u],
  [/[-+±]$/u, /^\p{N}/u],
  [/[\p{L}\p{N})]$/u, /^[⁰¹²³⁴-⁹⁺⁻^]/u],
  [/[⁺⁻^]$/u, /^[\p{L}\p{N}]/u],
  [/(?<![\p{N}.,])\p{N}{1,3}(?: \p{N}{3})* $/u, /^\p{N}{3}(?!\p{N})/u],
  [/(?<![\p{N}.,])\p{N}{1,3}(?: \p{N}{3})*$/u, /^ \p{N}{3}(?!\p{N})/u],
];
/** Whether `at` splits a word, a marker or a figure of `text` (folded and normalized). */
function splits(text: string, at: number): boolean {
  const left = text.slice(Math.max(at - 24, 0), at);
  const right = text.slice(at, at + 24);
  if (WORD.test([...left].at(-1) ?? '') && WORD.test([...right][0] ?? '')) return true;
  for (const m of (left + right).matchAll(MARKER)) if (m.index < left.length && m.index + m[0].length > left.length) return true;
  return FIGURE_CUTS.some(([before, after]) => before.test(left) && after.test(right));
}

/**
 * Where a quote is in a text, both folded and normalized: the first occurrence that starts and ends
 * at word boundaries, or -1. «adequate» is not in «inadequate», nor «25 mg» in «125 mg» or «1,25 mg», nor
 * «20 °C» in «-20 °C»: a cut word or figure can say the opposite of what the passage says.
 */
function wholeWordsAt(text: string, quote: string): number {
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    if (!splits(text, at) && !splits(text, at + quote.length)) return at;
  }
  return -1;
}

/**
 * Where a restored quote is in a passage's content as stored, compared as verification compares
 * (normalized, case ignored): the first occurrence, as offsets in the raw content. Null when it is not
 * there in clear, as when it crosses a term masked at the chunk boundary.
 */
function locate(content: string, quote: string): QuoteMatch | null {
  const needle = normalize(quote);
  if (needle === '') return null;
  const map = normalized(content);
  const start = wholeWordsAt(fold(map.text), fold(needle));
  if (start < 0) return null;
  return { start: map.from[start] as number, end: map.to[start + needle.length - 1] as number };
}

/**
 * Whether a citation holds (stage E4, «Salida estructurada y citas»): its handle is a passage of the
 * snapshot, the quote has at least 20 characters (code points) and 4 words, and it is literally in
 * that passage, no word or figure cut at its ends. The comparison happens where the model read: the
 * quote as it wrote it, markers included, against the text the passage was sent as, both normalized
 * and ignoring case. Never the restored quote: a name the model typed itself, or added beside a
 * marker, would pass for the term. `restored`, the quote with its terms back, is only looked for in
 * the passage's clear content, for a verified quote's `match` (`locate`).
 */
export function verifyCitation(passages: readonly CitablePassage[], ref: string, written: string, restored: string = written): CitationCheck {
  const passage = passages.find((p) => p.handle === ref);
  if (!passage) return { verified: false, match: null, reason: 'unknown_ref' };
  const needle = normalize(written);
  if ([...needle].length < QUOTE_MIN_CHARS || wordsOf(needle) < QUOTE_MIN_WORDS) return { verified: false, match: null, reason: 'too_short' };
  if (wholeWordsAt(fold(normalize(passage.sent)), fold(needle)) < 0) return { verified: false, match: null, reason: 'not_found' };
  return { verified: true, match: locate(passage.content, restored), reason: null };
}

/**
 * The section a rule's finding belongs to: contradictions and missing evidence by their type, gaps
 * by what the rule looks at (EVL-D5).
 */
export const RULE_SECTION: Record<RuleId, FindingSection> = {
  required_fields: 'missing_evidence',
  deviation_report: 'missing_evidence',
  documents_ready: 'missing_evidence',
  date_order: 'contradictions',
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
    const declared = 'status' in section ? section.status : null;
    const status = declared === 'assessed' && supported === 0 ? 'insufficient_evidence' : declared;
    const field = VALUE_OF[key];
    const value = field === undefined ? null : ((section as Record<string, unknown>)[field] as string | null);
    sections.push({ section: SECTION_OF_OUTPUT[key], status, value: status === 'assessed' ? value : null });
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
