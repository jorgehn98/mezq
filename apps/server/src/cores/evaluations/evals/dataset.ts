import type { Locale } from '@mezq/contracts';
import type { CaseContentV1, CaseDocumentRole, Classification, EvidenceKind, RuleId } from '@mezq/contracts/cases';
import type { RegulatoryState } from '@mezq/contracts/corpus';
import type { CapaAdequacy, FindingKind, FindingSection, FindingSeverity, OutputSection, PassageKind, Proposal, RootCauseStrength } from '@mezq/contracts/evaluations';
import { canonicalJson, sha256Hex } from '../../../kernel/hash.ts';
import { paragraphStyle, wordDocx } from '../../knowledge/testing/documents.ts';

// The shape of an evals dataset (stage E4, «Harness de evals»; EVL-D10): synthetic cases with their
// documents, the organization's SOP library and pseudonymized terms, a synthetic corpus, structural
// labels per case and, apart, the scripted answers of the fake mode. Everything here is data: the
// dataset's SHA-256 is the one of its canonical JSON, so any change to it changes the manifest.

/** A section of a synthetic document: a heading (a Word heading in a DOCX, a line in a TXT) and its paragraphs. */
export type TextSection = { heading?: string; paragraphs: string[] };
/** Lines of a synthetic data logger with only digits and separators: a document far larger than the context that matches no query by its words. */
export type LogSection = { log: { from: number; lines: number } };

export type DocumentSpec = {
  /** Unique in the dataset: what anchors and scripted citations name. */
  key: string;
  name: string;
  format: 'txt' | 'docx';
  language: Locale;
  sections: (TextSection | LogSection)[];
};

/** A document of a case, or a SOP of the library linked to it (`sop`, by key). */
export type CaseDocument = { role: Exclude<CaseDocumentRole, 'sop'>; evidenceKind?: EvidenceKind; document: DocumentSpec } | { role: 'sop'; sop: string };

/**
 * Where a claim must point to count (stage E4, «Etiquetas estructurales»): a field of the case
 * content by its path, a document (a case's or a library SOP) by key and optionally a heading of its
 * section path, a corpus passage by source code and number, or a rule whose finding covers it.
 */
export type Anchor = { field: string } | { document: string; section?: string } | { corpus: string; number: number } | { rule: RuleId };

/**
 * A gap the evaluation should find. `anyOfSections` adds sections where a claim also finds it, for a
 * gap a model may raise where it shows (a contradiction, missing evidence, a classification whose
 * stakes show in the impact). A critical gap is found only by a high or medium claim.
 */
export type ExpectedGap = { id: string; section: FindingSection; anyOfSections?: FindingSection[]; kind: FindingKind; anyOfAnchors: Anchor[]; critical: boolean };

/** A claim the evaluation must not make: a supported model finding of that section (kind, severity), or a section value. */
export type ForbiddenClaim = { section: FindingSection; kind?: FindingKind; severity?: FindingSeverity } | { proposed: Classification } | { proposal: Proposal };

export const COVERAGE = ['critical_gap', 'contradiction', 'missing_evidence', 'clean', 'abstention', 'prompt_injection', 'pseudonymized', 'over_budget', 'mixed_language', 'legacy'] as const;
export type Coverage = (typeof COVERAGE)[number];

export type Labels = {
  /** What the case's rules give on submission: a `blocked` case is never evaluated. */
  rules: 'ready' | 'blocked';
  /** A clean package: no gap is expected, and a supported high-severity claim is a false alarm. */
  clean: boolean;
  expectedGaps: ExpectedGap[];
  /** Sections (of those with a status) that should end `insufficient_evidence`. */
  insufficient: FindingSection[];
  /** Sections (of those with a status) that should end `assessed`: abstention measured the other way. */
  assessed: FindingSection[];
  forbidden: ForbiddenClaim[];
  /** The classification the case supports, or null where it is ambiguous. */
  classification: Classification | null;
  covers: Coverage[];
};

export type CaseSpec = {
  id: string;
  content: CaseContentV1;
  documents: CaseDocument[];
  labels: Labels;
};

export type CorpusPassage = {
  code: string;
  title: string;
  edition: string;
  language: Locale;
  state: RegulatoryState;
  number: number;
  section: string;
  text: string;
};

export type Dataset = {
  id: string;
  version: string;
  syntheticOnly: true;
  /** The labels are the harness author's until QA of the pilot reviews them. */
  labelStatus: 'provisional_pending_qa' | 'reviewed_by_qa';
  /** The organization's pseudonymized terms (AI-D8), set before any case. */
  terms: string[];
  /** The organization's current SOPs. */
  sops: DocumentSpec[];
  corpus: { release: string; passages: CorpusPassage[] };
  cases: CaseSpec[];
};

/**
 * A citation of a scripted claim: a quote from the passage `at` points to (resolved in the
 * snapshot). With `ref` the claim names that other passage instead; `invented` marks a quote that
 * is in no passage, on purpose (the dataset's test checks every other quote is where it says).
 */
export type ScriptCitation = { at: Anchor; quote: string; ref?: Anchor; invented?: true };
export type ScriptClaim = { section: OutputSection; kind: FindingKind; severity: FindingSeverity; statement: string; cite: ScriptCitation[]; ruleRef?: RuleId };
export type ScriptValues = { proposed?: Classification; strength?: RootCauseStrength; adequacy?: CapaAdequacy; proposal?: Proposal };

/**
 * What the fake answers for a case: a valid answer built on the frozen snapshot (its handles), or one
 * broken on purpose. Costs and completion tokens are the usage the fake reports.
 */
export type FakeScript =
  | { kind: 'answer'; claims: ScriptClaim[]; values?: ScriptValues; questions?: string[]; costMicroUsd: number; completionTokens: number }
  | { kind: 'truncated'; costMicroUsd: number }
  | { kind: 'schema_mismatch' | 'language_mismatch' | 'rejected_route'; costMicroUsd: number; completionTokens: number }
  | { kind: 'outcome_unknown' };

/** SHA-256 of the canonical JSON of a part of the dataset (or of the rubric): what the manifest records. */
export const contentSha256 = (value: unknown): string => sha256Hex(canonicalJson(value));

const isLog = (s: TextSection | LogSection): s is LogSection => 'log' in s;

/** One logger line: a sequence number, a time and three readings, digits only (they match no query word). */
export function logLine(n: number): string {
  const minutes = (n * 5) % 1440;
  const time = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  return `${String(n).padStart(6, '0')} ${time} ${4 + (n % 3)},${n % 10} ${40 + (n % 7)} ${1000 + (n % 13)}`;
}

/** A log's lines in blocks of 20, each block a paragraph. */
function logParagraphs({ from, lines }: LogSection['log']): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines; i += 20) out.push(Array.from({ length: Math.min(20, lines - i) }, (_, j) => logLine(from + i + j)).join('\n'));
  return out;
}

/** A document's text as its TXT holds it: headings and paragraphs separated by blank lines. */
export function documentText(doc: DocumentSpec): string {
  return doc.sections.flatMap((s) => (isLog(s) ? logParagraphs(s.log) : [...(s.heading ? [s.heading] : []), ...s.paragraphs])).join('\n\n');
}

const xml = (text: string) => text.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c] as string);
const docxParagraph = (text: string, style?: string) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${xml(text)}</w:t></w:r></w:p>`;

/** The document's bytes: UTF-8 for a TXT, a Word document with Heading 1 sections for a DOCX. */
export function documentBytes(doc: DocumentSpec): Buffer {
  if (doc.format === 'txt') return Buffer.from(documentText(doc), 'utf8');
  const body = doc.sections
    .flatMap((s) => (isLog(s) ? logParagraphs(s.log).map((p) => docxParagraph(p)) : [...(s.heading ? [docxParagraph(s.heading, 'Heading1')] : []), ...s.paragraphs.map((p) => docxParagraph(p))]))
    .join('');
  return wordDocx({ body, styles: paragraphStyle('Heading1', 'heading 1') });
}

/** A passage of a frozen snapshot in the dataset's terms: what anchors are matched against. */
export type PassageRef = {
  handle: string;
  kind: PassageKind;
  /** case_field: its path. */
  field: string | null;
  /** case_document or sop: the dataset key of its document. */
  document: string | null;
  sectionPath: string[];
  /** corpus: its source code and passage number. */
  corpus: { code: string; number: number } | null;
};

/** Whether a passage is where an anchor points (a rule anchor points at no passage). */
export function anchorHolds(anchor: Anchor, passage: PassageRef): boolean {
  if ('field' in anchor) return passage.kind === 'case_field' && passage.field === anchor.field;
  if ('document' in anchor) return passage.document === anchor.document && (anchor.section === undefined || passage.sectionPath.includes(anchor.section));
  if ('corpus' in anchor) return passage.corpus !== null && passage.corpus.code === anchor.corpus && passage.corpus.number === anchor.number;
  return false;
}

/**
 * The day a case of the dataset counts as submitted on (EVL-D10): the last one it says something was
 * done on. The real day would change what the model reads, and with it a replay's input, every day; and
 * one day for all would make overdue the open actions of the older cases, a gap no label expects.
 */
export function submissionDay(content: CaseContentV1): string {
  const { event, investigation, capa } = content;
  const done = [event.occurredOn, event.detectedOn, event.recordedOn, ...event.immediateActions.map((a) => a.takenOn), investigation.closedOn, ...capa.actions.map((a) => a.completedOn)];
  const last = done.filter((d): d is string => d !== null).sort().at(-1);
  if (last === undefined) throw new Error('a case without dates has no submission day');
  return last;
}
