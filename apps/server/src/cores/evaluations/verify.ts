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
import type { Pseudonymizer } from '../ai/index.ts';

/** A passage as verification reads it: its handle and its content as stored (in clear). */
export type CitablePassage = { handle: string; content: string };

export type CitationCheck =
  | { verified: true; match: QuoteMatch; reason: null }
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
  /** The model's id for the claim (`c01`); null for a rule's finding. */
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

const QUOTES: Record<string, string> = { '“': '"', '”': '"', '«': '"', '»': '"', '„': '"', '‘': "'", '’': "'", '–': '-', '—': '-', '‑': '-' };

/**
 * The form quotes and passages are compared in: NFC, every run of white space as one space and no
 * space at the ends, and typographic quotes and dashes as their ASCII forms. Case is not touched
 * here: it is ignored only while comparing, so match offsets point into this text.
 */
export function normalize(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[“”«»„‘’–—‑]/g, (c) => QUOTES[c] ?? c)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lowercase that keeps every character's length, so an offset in the folded text is one in the original. */
const fold = (text: string) =>
  Array.from(text, (c) => {
    const lower = c.toLowerCase();
    return lower.length === c.length ? lower : c;
  }).join('');

/**
 * Whether a citation holds (stage E4, «Salida estructurada y citas»): its handle is a passage of the
 * snapshot, the quote has at least 20 characters and 4 words, and it is literally in that passage.
 * The comparison happens where the model read: both sides go through `forward`, then `normalize`,
 * and case is ignored. The match is the first occurrence, as offsets in the passage's forwarded,
 * normalized text.
 */
export function verifyCitation(passages: readonly CitablePassage[], ref: string, quote: string, pseudonymizer: Pseudonymizer): CitationCheck {
  const passage = passages.find((p) => p.handle === ref);
  if (!passage) return { verified: false, match: null, reason: 'unknown_ref' };
  const needle = normalize(pseudonymizer.forward(quote));
  if ([...needle].length < QUOTE_MIN_CHARS || needle.split(' ').length < QUOTE_MIN_WORDS) return { verified: false, match: null, reason: 'too_short' };
  const haystack = normalize(pseudonymizer.forward(passage.content));
  const start = fold(haystack).indexOf(fold(needle));
  if (start < 0) return { verified: false, match: null, reason: 'not_found' };
  return { verified: true, match: { start, end: start + needle.length }, reason: null };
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
 * findings of origin `rule` that never went through the model.
 */
export function applyVerification(output: EvaluationOutputV1, passages: readonly CitablePassage[], ruleResults: readonly RuleResult[], pseudonymizer: Pseudonymizer): Verification {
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
    for (const claim of section.claims) {
      const citations = claim.citations.map(({ ref, quote }) => {
        const check = verifyCitation(passages, ref, quote, pseudonymizer);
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
        claimId: claim.id,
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